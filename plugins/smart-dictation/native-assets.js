const { createHash, randomUUID } = require('crypto');
const { createReadStream, createWriteStream } = require('fs');
const { mkdir, readFile, stat, rename, rm, writeFile } = require('fs/promises');
const { join } = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { execFile } = require('child_process');
const { promisify } = require('util');

const VERSION = '0.1.0';
const MODEL = {
  file: 'nemotron-3.5-asr-streaming-0.6b.q8_0.gguf',
  revision: '1c8deaecc64b91f034d73e08dd8b64625eb3395d',
  sha256: 'a5c435f294eea8f88ce68dd27b8c3bfea7f777cb2fbba04fcd30eaa555f429ae',
  bytes: 741548352,
};
const BUILDS = {
  'macos-aarch64-metal': 'f1dff4f9dd9c96214f8cb78b982812459132df8a4ad1a42409fd94de4a366244',
  'macos-aarch64-cpu': '971661d38d4bf97a63c528d13041a964316d25068d8df045e5b4839848092f25',
  'macos-x86_64-cpu': '042a4612e07460fab6a39b5d862aa1e39d0ac3eaedfdb979f3f5fc12de510c20',
  'linux-x86_64-cpu': '0f74131d631ad2c694cf0ec53490866bb6461147959589a69fb6fc231944065b',
  'linux-aarch64-cpu': '0e4112255d566de7bdd142f239e984995c4447103ba8feb41f2bb5c559d561d3',
};

// Exact archive sizes from the v0.1.0 release, so a runaway download is refused as it arrives.
const BUILD_BYTES = {
  'macos-aarch64-metal': 3465028,
  'macos-aarch64-cpu': 3299661,
  'macos-x86_64-cpu': 3618245,
  'linux-x86_64-cpu': 4583913,
  'linux-aarch64-cpu': 4328117,
};

function selectBuild(device = 'auto', platform = process.platform, arch = process.arch) {
  if (!['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
    throw new Error('Dictation supports Mac and Ubuntu on Apple Silicon, Intel/AMD or ARM64.');
  }
  const metal = platform === 'darwin' && arch === 'arm64' && device !== 'cpu';
  if (device === 'mps' && !metal) throw new Error('Apple Metal requires an Apple Silicon Mac. Choose Automatic or CPU.');
  const key = `${platform === 'darwin' ? 'macos' : 'linux'}-${arch === 'arm64' ? 'aarch64' : 'x86_64'}-${metal ? 'metal' : 'cpu'}`;
  return { key, metal, sha256: BUILDS[key], bytes: BUILD_BYTES[key], file: `nemo-speech-${VERSION}-${key}.tar.gz` };
}

async function checksum(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// A file that already passed its SHA-256 check is remembered by size and mtime, so a 742 MB model
// is not re-hashed on every start. Any change to the file invalidates the record.
async function isVerified(path, expected, bytes) {
  const info = await stat(path);
  if (bytes && info.size !== bytes) return false;
  try {
    const mark = JSON.parse(await readFile(`${path}.verified`, 'utf8'));
    if (mark.sha256 === expected && mark.size === info.size && mark.mtimeMs === Math.round(info.mtimeMs)) return true;
  } catch {}
  if (await checksum(path) !== expected) return false;
  const mark = { sha256: expected, size: info.size, mtimeMs: Math.round(info.mtimeMs) };
  await writeFile(`${path}.verified`, JSON.stringify(mark), { mode: 0o600 }).catch(() => {});
  return true;
}

// Downloads into a stable `.part` file and resumes it with a Range request, so cancelling or
// losing the connection does not throw away a large partial download. Only a failed verification
// deletes it. `bytes` is the exact expected size: a longer stream is refused as it arrives.
const downloading = new Map();
async function download(url, path, expected, options = {}) {
  // One writer per file: a cancel followed by an immediate retry must not append to the same .part.
  const previous = downloading.get(path) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => downloadOnce(url, path, expected, options));
  downloading.set(path, run);
  try { return await run; } finally { if (downloading.get(path) === run) downloading.delete(path); }
}

async function downloadOnce(url, path, expected, { signal, onProgress = () => {}, bytes, idleMs = 60_000, restarted = false } = {}) {
  try { if (await isVerified(path, expected, bytes)) return; } catch {}
  const partial = `${path}.part`;
  let digest = createHash('sha256');
  let received = 0;
  try {
    const existing = (await stat(partial)).size;
    if (existing > 0 && (!bytes || existing < bytes)) {
      for await (const chunk of createReadStream(partial)) digest.update(chunk);
      received = existing;
    } else await rm(partial, { force: true });
  } catch {}
  const idle = new AbortController();
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new Error('The download stalled. Try again.')), idleMs);
    timer.unref?.();
  };
  const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  try {
    arm();
    const response = await fetch(url, { signal: combined, headers: received ? { Range: `bytes=${received}-` } : {} });
    if (response.status === 416 && received) {
      // The server says the range starts past its file. If what we hold is already the whole,
      // verified file use it; otherwise it cannot be resumed, so start again from nothing (once).
      await response.body?.cancel().catch(() => {});
      if (bytes && received === bytes && digest.digest('hex') === expected) { await rename(partial, path); return; }
      await rm(partial, { force: true });
      if (restarted) throw new Error('Download failed (416). Try again.');
      return downloadOnce(url, path, expected, { signal, onProgress, bytes, idleMs, restarted: true });
    }
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}). Try again.`);
    const declared = Number(response.headers.get('content-length')) || 0;
    if (received && response.status !== 206) {
      // A 200 during a resume is either the server ignoring Range (the whole file follows) or some
      // other page (a captive portal, a proxy error). Only the whole file of the right size, and not a
      // web page, replaces the partial download; anything else leaves it for the next attempt.
      const type = String(response.headers.get('content-type') || '');
      if (!bytes || declared !== bytes || /^text\/html/i.test(type)) {
        await response.body.cancel().catch(() => {});
        throw new Error('The server did not continue the download, so the partial file was kept. Try again.');
      }
      received = 0; digest = createHash('sha256');
    }
    if (bytes && declared && received + declared > bytes) throw new Error('Download exceeds its expected size.');
    const total = bytes || (declared ? received + declared : 0);
    let lastPercent = -10;
    await pipeline(response.body, new Transform({
      transform(chunk, encoding, callback) {
        arm();
        received += chunk.length;
        if (bytes && received > bytes) return callback(new Error('Download exceeds its expected size.'));
        digest.update(chunk);
        const percent = total ? Math.floor(received * 100 / total) : 0;
        if (percent >= lastPercent + 5) { lastPercent = percent; onProgress(percent); }
        callback(null, chunk);
      },
    }), createWriteStream(partial, { flags: received && response.status === 206 ? 'a' : 'w', mode: 0o600 }), { signal: combined });
    if ((bytes && received !== bytes) || digest.digest('hex') !== expected) {
      await rm(partial, { force: true });
      throw new Error('Downloaded speech files failed verification. Try again.');
    }
    await rename(partial, path);
  } catch (error) {
    if (idle.signal.aborted && !signal?.aborted) throw idle.signal.reason;
    throw error;
  } finally { clearTimeout(timer); }
}

// The Linux archives unpack to `nemo-speech-<version>-<build>/`, the macOS ones to `nemo-speech/`.
// Strip the top folder so both land at `nemo-speech/bin/nemo-speech`. A half-finished earlier
// install leaves a non-empty folder that rename cannot replace, so it is removed first, and the
// archive is deleted once it has been installed.
async function installArchive(archive, installDir, signal) {
  const staging = `${installDir}.${randomUUID()}.tmp`;
  try {
    await mkdir(join(staging, 'nemo-speech'), { recursive: true });
    await promisify(execFile)('tar', ['-xzf', archive, '-C', join(staging, 'nemo-speech'), '--strip-components=1'], { signal, timeout: 60_000 });
    signal?.throwIfAborted();
    await stat(join(staging, 'nemo-speech', 'bin', 'nemo-speech'));
    await rm(installDir, { recursive: true, force: true });
    await rename(staging, installDir);
  } finally { await rm(staging, { recursive: true, force: true }); }
  await rm(archive, { force: true });
  await rm(`${archive}.verified`, { force: true });
}

async function ensureAssets(dataDir, device, signal, onStatus = () => {}) {
  const build = selectBuild(device);
  const root = join(dataDir, 'runtime', 'nemotron');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const installDir = join(root, `${VERSION}-${build.key}`);
  const binary = join(installDir, 'nemo-speech', 'bin', 'nemo-speech');
  try { await stat(binary); } catch {
    const archive = join(root, build.file);
    await download(`https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${VERSION}/${build.file}`,
      archive, build.sha256, { signal, bytes: build.bytes, onProgress: (n) => onStatus(`Downloading speech runtime… ${n}%`) });
    await installArchive(archive, installDir, signal);
  }
  const model = join(root, MODEL.file);
  onStatus('Checking the local speech model…');
  await download(`https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b/resolve/${MODEL.revision}/${MODEL.file}`,
    model, MODEL.sha256, { signal, bytes: MODEL.bytes, onProgress: (n) => onStatus(`Downloading speech model (742 MB, first use)… ${n}%`) });
  return { binary, model, metal: build.metal };
}

module.exports = { selectBuild, ensureAssets, installArchive, download, checksum, MODEL, BUILDS, BUILD_BYTES };
