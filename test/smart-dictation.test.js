const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync } = require('fs');
const { tmpdir } = require('os');
const { dirname, join, resolve } = require('path');
const { ConfigStore } = require('../src/config-store');
const { PluginManager } = require('../src/plugin-manager');
const { readPluginManifest } = require('../src/plugin-manifest');
const { SpeechRuntime, RecognitionStream, MAX_AUDIO_BYTES } = require('../plugins/smart-dictation/speech-runtime');

const PLUGIN_DIR = resolve(__dirname, '../plugins/smart-dictation');
const tempDir = () => mkdtempSync(join(tmpdir(), 'clideck-smart-dictation-'));

async function grammar() {
  const source = readFileSync(join(PLUGIN_DIR, 'public/grammar.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

test('Dictation keeps its existing plugin identity and ships inert with Ctrl+Alt+M activation', async (t) => {
  const dataDir = tempDir();
  const manager = new PluginManager({
    dataDir,
    configStore: new ConfigStore({ dataDir }),
    log: () => {},
  });
  t.after(() => manager.close());
  await manager.start();
  const plugin = manager.snapshot().find((entry) => entry.id === 'smart-dictation');
  assert.equal(plugin.name, 'Dictation');
  assert.equal(plugin.enabled, false);
  assert.equal(plugin.status, 'disabled');
  assert.equal(plugin.values.shortcut, 'Ctrl+Alt+KeyM');
  assert.equal(plugin.values['wake-phrase'], undefined);
  assert.equal(readPluginManifest(PLUGIN_DIR).commands.length, 0);
  assert.equal(require('fs').existsSync(join(dataDir, 'plugin-data/smart-dictation/runtime')), false);
});

test('shortcut completion adds a separator without duplicating punctuation', async () => {
  const { finishedDraft } = await grammar();
  for (const punctuation of ['!', '?', '.', ',']) {
    assert.equal(finishedDraft(`finished${punctuation}`), `finished${punctuation} `);
  }
  assert.equal(finishedDraft('finished'), 'finished. ');
});


const { selectBuild, download } = require('../plugins/smart-dictation/native-assets');
const { WebSocketServer } = require('ws');
const http = require('http');
const { createHash } = require('crypto');

const tick = () => new Promise((r) => setTimeout(r, 10));
async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() >= deadline) throw new Error('Timed out'); await tick(); }
}

test('native build selection covers Apple Silicon, Intel Mac and both Ubuntu architectures', () => {
  assert.equal(selectBuild('auto', 'darwin', 'arm64').key, 'macos-aarch64-metal');
  assert.equal(selectBuild('cpu', 'darwin', 'arm64').key, 'macos-aarch64-cpu');
  assert.equal(selectBuild('auto', 'darwin', 'x64').key, 'macos-x86_64-cpu');
  assert.equal(selectBuild('auto', 'linux', 'x64').key, 'linux-x86_64-cpu');
  assert.equal(selectBuild('auto', 'linux', 'arm64').key, 'linux-aarch64-cpu');
  assert.throws(() => selectBuild('mps', 'linux', 'x64'), /Apple Silicon/);
  assert.throws(() => selectBuild('auto', 'win32', 'x64'), /supports Mac and Ubuntu/);
});

test('verified downloads are reused and a bad replacement cannot overwrite a valid file', async (t) => {
  let requests = 0;
  const body = Buffer.from('verified asset');
  const hash = createHash('sha256').update(body).digest('hex');
  const server = http.createServer((req, res) => { requests++; res.end(body); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/model`;
  const path = join(tempDir(), 'model');
  await download(url, path, hash, { bytes: body.length });
  await download(url, path, hash, { bytes: body.length });
  assert.equal(requests, 1);
  await assert.rejects(download(url, path, '0'.repeat(64)), /verification/);
  assert.deepEqual(readFileSync(path), body);
  assert.deepEqual(require('fs').readdirSync(dirname(path)).filter((name) => !name.endsWith('.verified')), ['model']);
});

test('the native model warms once and a stopped startup cannot spawn a late process', async () => {
  const runtime = new SpeechRuntime({ dataDir: tempDir() });
  let starts = 0;
  runtime.startWorker = async () => { starts++; };
  await Promise.all([runtime.start(), runtime.start()]);
  assert.equal(starts, 1);
  let resolveAssets;
  const cancelled = new SpeechRuntime({ dataDir: tempDir(), ensureAssets: () => new Promise((r) => { resolveAssets = r; }) });
  const loading = cancelled.start();
  cancelled.stop();
  resolveAssets({ binary: '/must-never-run', model: '/unused' });
  await assert.rejects(loading, /abort/i);
  assert.equal(cancelled.worker, null);
});

async function realtime(t, onMessage) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => server.on('listening', r));
  const requests = [];
  let socket;
  server.on('connection', (ws, req) => {
    socket = ws;
    assert.equal(req.headers.authorization, 'Bearer secret');
    ws.on('message', (raw, binary) => {
      if (binary) { requests.push(Buffer.from(raw)); onMessage?.(ws, raw, true); return; }
      const event = JSON.parse(raw);
      requests.push(event);
      if (event.type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }));
      else onMessage?.(ws, event, false);
    });
    ws.send(JSON.stringify({ type: 'session.created' }));
  });
  t.after(() => { for (const ws of server.clients) ws.terminate(); server.close(); });
  const texts = [], errors = [];
  const stream = new RecognitionStream(`http://127.0.0.1:${server.address().port}`, 'secret', (s) => texts.push(s), (e) => errors.push(e));
  t.after(() => stream.cancel());
  await stream.ready;
  return { stream, texts, errors, requests, emit: (event) => socket.send(JSON.stringify(event)), socket };
}

test('real streaming socket shows partials, replaces each final, and drains before finishing', async (t) => {
  let finishRequested = false;
  const x = await realtime(t, (ws, event, binary) => { if (!binary && event.type === 'input_audio_buffer.commit') finishRequested = true; });
  const pcm = Buffer.from([1, 0, 2, 0]);
  x.stream.push(pcm);
  await until(() => x.requests.some(Buffer.isBuffer));
  assert.deepEqual(x.requests.find(Buffer.isBuffer), pcm);
  x.emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'helo' });
  await until(() => x.texts.length === 1);
  assert.equal(x.texts[0], 'helo');
  x.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hello.' });
  x.emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'More' });
  await until(() => x.texts.length === 3);
  assert.equal(x.texts[2], 'Hello. More');
  let finished = false;
  const completion = x.stream.finish().then(() => { finished = true; });
  await until(() => finishRequested);
  assert.equal(finished, false);
  x.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'More words.' });
  x.emit({ type: 'input_audio_buffer.committed' });
  await completion;
  assert.equal(x.texts.at(-1), 'Hello. More words.');
  assert.equal(x.stream.closed, true);
  assert.deepEqual(x.errors, []);
});

test('stream cancellation rejects a pending finish and ignores late words', async (t) => {
  const x = await realtime(t);
  const finishing = x.stream.finish();
  x.stream.cancel();
  await assert.rejects(finishing, /cancelled/);
  x.emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'late' });
  await tick();
  assert.deepEqual(x.texts, []);
});

test('socket failure preserves received text and reports failure, with bounded audio', async (t) => {
  const x = await realtime(t);
  x.stream.bytes = MAX_AUDIO_BYTES;
  assert.throws(() => x.stream.push(Buffer.alloc(2)), /five minutes/);
  x.emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Retained' });
  await until(() => x.texts.length);
  x.socket.terminate();
  await until(() => x.errors.length);
  assert.deepEqual(x.texts, ['Retained']);
  assert.equal(x.stream.closed, true);
});

test('the backend binds streams, preserves order, and cancels pending preparation', async () => {
  const runtimePath = require.resolve('../plugins/smart-dictation/speech-runtime');
  const serverPath = require.resolve('../plugins/smart-dictation/server');
  const original = require.cache[runtimePath].exports;
  const streams = [];
  let resolveOpen, delayOpen = false;
  class FakeRuntime {
    async openStream(onText, onError) {
      const stream = { pushed: [], cancelled: false, onText, onError,
        push(audio) { this.pushed.push(audio); onText('live words'); },
        async finish() { onText('Final words.'); }, cancel() { this.cancelled = true; } };
      streams.push(stream);
      if (delayOpen) await new Promise((r) => { resolveOpen = r; });
      return stream;
    }
    stop() {}
  }
  require.cache[runtimePath].exports = { SpeechRuntime: FakeRuntime };
  delete require.cache[serverPath];
  const handlers = new Map(), events = [];
  const api = {
    dataDir: tempDir(), getSetting: () => 'auto',
    onClientMessage: (name, handler) => handlers.set(name, handler),
    onSettingsChange() {}, onShutdown() {},
    getSession: async (id) => (id === 'S' ? { live: true } : null),
    sendToClients: (event, data) => events.push({ event, data }),
  };
  try {
    require(serverPath).activate(api);
    const envelope = { streamId: 'stream_123', sessionId: 'S' };
    await handlers.get('audio')({ ...envelope, audio: 'AAAA' });
    assert.equal(streams.length, 0);
    await handlers.get('prepare')(envelope);
    await handlers.get('audio')({ ...envelope, sessionId: 'other', audio: 'AAAA' });
    assert.equal(streams[0].pushed.length, 0);
    await handlers.get('audio')({ ...envelope, audio: 'AAAAAA==' });
    assert.equal(events.at(-1).data.text, 'live words');
    await handlers.get('finish')(envelope);
    assert.deepEqual(events.slice(-2).map((e) => e.event), ['transcript', 'finished']);
    assert.equal(events.at(-2).data.text, 'Final words.');
    assert.equal(events.at(-2).data.revision, 2);
    await handlers.get('prepare')(envelope);
    await handlers.get('audio')({ ...envelope, audio: 'A'.repeat(48004) });
    assert.equal(events.at(-1).event, 'error');
    assert.equal(streams[1].cancelled, true);
    delayOpen = true;
    const pending = handlers.get('prepare')(envelope);
    await tick();
    await handlers.get('cancel')(envelope);
    const before = events.length;
    resolveOpen(); await pending;
    assert.equal(streams[2].cancelled, true);
    assert.equal(events.length, before);
    await handlers.get('prepare')({ ...envelope, sessionId: 'missing' });
    assert.equal(streams.length, 3);
    assert.match(events.at(-1).data.body, /live terminal/);
  } finally {
    require.cache[runtimePath].exports = original;
    delete require.cache[serverPath];
  }
});

test('a verified file is not hashed again, and a changed file is', async (t) => {
  const body = Buffer.from('verified asset');
  const hash = createHash('sha256').update(body).digest('hex');
  const dir = tempDir();
  const path = join(dir, 'model');
  require('fs').writeFileSync(path, body);
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; res.end(body); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/model`;
  await download(url, path, hash, { bytes: body.length });
  assert.ok(require('fs').existsSync(`${path}.verified`), 'the verified marker is written');
  // Same size and mtime but corrupt contents: the marker is trusted, which is the point of it.
  const info = require('fs').statSync(path);
  require('fs').writeFileSync(path, Buffer.from('tampered asset'));
  require('fs').utimesSync(path, info.atime, info.mtime);
  await download(url, path, hash, { bytes: body.length });
  assert.equal(requests, 0, 'an unchanged size and mtime skips the re-hash');
  require('fs').writeFileSync(path, Buffer.from('other contents'));
  await download(url, path, hash, { bytes: body.length });
  assert.equal(requests, 1, 'a changed file is checked and fetched again');
  assert.deepEqual(readFileSync(path), body);
});

test('downloads refuse oversize bodies, give up on a stall, and resume after a cancel', async (t) => {
  const body = Buffer.alloc(200_000, 7);
  const hash = createHash('sha256').update(body).digest('hex');
  let mode = 'full';
  const ranges = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range || '');
    if (mode === 'stall') { res.writeHead(200, { 'content-length': body.length }); res.write(body.subarray(0, 1000)); return; }
    if (mode === 'half') {
      res.writeHead(200, { 'content-length': body.length }); res.write(body.subarray(0, 100_000));
      setTimeout(() => res.destroy(), 20); return;
    }
    const match = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (match) { res.writeHead(206); res.end(body.subarray(Number(match[1]))); return; }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/model`;

  await assert.rejects(download(url, join(tempDir(), 'big'), hash, { bytes: 1000 }), /exceeds/);

  mode = 'stall';
  await assert.rejects(download(url, join(tempDir(), 'stalled'), hash, { bytes: body.length, idleMs: 300 }), /stalled/);

  mode = 'half';
  const path = join(tempDir(), 'model');
  await assert.rejects(download(url, path, hash, { bytes: body.length }));
  assert.ok(require('fs').statSync(`${path}.part`).size > 0, 'the partial download is kept');
  mode = 'full';
  await download(url, path, hash, { bytes: body.length });
  assert.match(ranges.at(-1), /^bytes=\d+-$/, 'the retry asks only for the missing bytes');
  assert.deepEqual(readFileSync(path), body);
  assert.equal(require('fs').existsSync(`${path}.part`), false);
});

test('the speech binary gets an allowlisted environment, and a stranger on its port is refused', async (t) => {
  const { childEnvironment } = require('../plugins/smart-dictation/speech-runtime');
  const env = childEnvironment('tok', { PATH: '/bin', HOME: '/h', LANG: 'C', OPENAI_API_KEY: 'x', CLIDECK_HOOK_TOKEN: 'y', TMPDIR: '/t' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', LANG: 'C', TMPDIR: '/t', NEMO_SPEECH_HTTP_API_KEY: 'tok' });
  const stranger = http.createServer((req, res) => res.end('{}'));
  await new Promise((r) => stranger.listen(0, '127.0.0.1', r));
  t.after(() => stranger.close());
  const runtime = new SpeechRuntime({ dataDir: tempDir() });
  runtime.url = `http://127.0.0.1:${stranger.address().port}`;
  await assert.rejects(runtime.verifyServer(new AbortController().signal), /Another program/);
  const real = http.createServer((req, res) => {
    res.statusCode = req.headers.authorization === `Bearer ${runtime.token}` ? 200 : 401; res.end('{}');
  });
  await new Promise((r) => real.listen(0, '127.0.0.1', r));
  t.after(() => real.close());
  runtime.url = `http://127.0.0.1:${real.address().port}`;
  await runtime.verifyServer(new AbortController().signal);
});

test('a microphone that ends mid-dictation keeps the draft and reports it', async () => {
  const path = join(PLUGIN_DIR, 'client.js');
  const source = readFileSync(path, 'utf8').replace(/from '\.\/public\/grammar\.js'/, `from ${JSON.stringify(require('url').pathToFileURL(join(PLUGIN_DIR, 'public/grammar.js')).href)}`);
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const handlers = {}; const sent = []; const composed = []; let closed = 0;
  const api = {
    getSettings: () => ({ values: {} }), registerHotkey: () => () => {}, onSettingsChange: () => () => {},
    onMicrophoneData: () => () => {}, onMicrophoneState: (fn) => { handlers.mic = fn; return () => {}; },
    onTerminalCompositionAction: () => () => {},
    onMessage: (name, fn) => { handlers[name] = fn; return () => {}; }, registerAction: () => () => {},
    getActiveSession: async () => ({ id: 's1', live: true }), openTerminalComposition: async () => {},
    updateTerminalComposition: (value) => composed.push(value), closeTerminalComposition: () => { closed++; },
    send: (event, data) => sent.push({ event, data }), startMicrophone: async () => {}, stopMicrophone: async () => {},
    toast: () => {}, commitTerminalDraft: async () => {},
  };
  let run;
  api.registerAction = (action) => { run = action.run; return () => {}; };
  await client.activate(api);
  run(); await new Promise((r) => setTimeout(r, 20));
  const prepare = sent.find((entry) => entry.event === 'prepare').data;
  handlers.status({ ...prepare, state: 'ready' });
  await new Promise((r) => setTimeout(r, 10));
  handlers.transcript({ ...prepare, revision: 1, text: 'draft words' });
  handlers.mic({ state: 'ended' });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(sent.some((entry) => entry.event === 'cancel'), 'the engine stream is cancelled');
  assert.equal(closed, 0, 'the composer stays open');
  const last = composed.at(-1);
  assert.equal(last.state, 'error');
  assert.equal(last.draft, 'draft words');
  assert.match(last.hint, /microphone disconnected/);
});

const { EventEmitter } = require('events');
function fakeSpawn({ enforceKey = true, track = {} } = {}) {
  return (binary, args, options) => {
    const port = Number(args[args.indexOf('--port') + 1]);
    track.env = options.env; track.args = args; track.modelProbes = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/ready') return res.end(JSON.stringify({ ready: true }));
      track.modelProbes++;
      const ok = !enforceKey || req.headers.authorization === `Bearer ${options.env.NEMO_SPEECH_HTTP_API_KEY}`;
      res.statusCode = ok ? 200 : 401; res.end('{}');
    });
    server.listen(port, '127.0.0.1');
    const child = new EventEmitter();
    Object.assign(child, { pid: process.pid, stdout: { resume() {} }, stderr: new EventEmitter(), kill() { server.close(); child.emit('close'); } });
    track.child = child;
    return child;
  };
}

test('the speech binary starts with an allowlisted environment and only after the key check', async (t) => {
  process.env.CLIDECK_TEST_SECRET = 'must-not-reach-the-child';
  t.after(() => { delete process.env.CLIDECK_TEST_SECRET; });
  const track = {};
  const runtime = new SpeechRuntime({ dataDir: tempDir(), ensureAssets: async () => ({ binary: 'bin', model: 'model', metal: false }),
    spawn: fakeSpawn({ track }), listenerCheck: async () => true });
  t.after(() => runtime.stop());
  await runtime.start();
  assert.equal('CLIDECK_TEST_SECRET' in track.env, false);
  assert.ok(Object.keys(track.env).every((key) => ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'NEMO_SPEECH_HTTP_API_KEY'].includes(key)));
  assert.equal(track.modelProbes, 2, 'one anonymous and one keyed probe');
  const lax = new SpeechRuntime({ dataDir: tempDir(), ensureAssets: async () => ({ binary: 'bin', model: 'model', metal: false }),
    spawn: fakeSpawn({ enforceKey: false }), listenerCheck: async () => true });
  t.after(() => lax.stop());
  await assert.rejects(lax.start(), /Another program/);
});

test('the key is never sent while another program holds the port, and the child failing to bind is fatal', async (t) => {
  const track = {};
  const runtime = new SpeechRuntime({ dataDir: tempDir(), ensureAssets: async () => ({ binary: 'bin', model: 'model', metal: false }),
    spawn: fakeSpawn({ track }), listenerCheck: async () => false });
  t.after(() => runtime.stop());
  const started = runtime.start();
  setTimeout(() => track.child.emit('close'), 700);
  await assert.rejects(started, /Speech runtime stopped/);
  assert.equal(track.modelProbes, 0, 'no keyed request reached the listener');
});

test('the listening socket check tells our own listener from a stranger', { skip: process.platform !== 'linux' }, async (t) => {
  const { listensOnPort } = require('../plugins/smart-dictation/speech-runtime');
  const server = http.createServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  assert.equal(await listensOnPort(process.pid, port), true);
  assert.equal(await listensOnPort(process.ppid, port), false);
  assert.equal(await listensOnPort(process.pid, port + 1), false);
});

function makeArchive(root, topFolder) {
  const fs = require('fs');
  const source = join(root, `src-${topFolder}`);
  fs.mkdirSync(join(source, topFolder, 'bin'), { recursive: true });
  fs.writeFileSync(join(source, topFolder, 'bin', 'nemo-speech'), '#!/bin/sh\n', { mode: 0o700 });
  const archive = join(root, `${topFolder}.tar.gz`);
  require('child_process').execFileSync('tar', ['-czf', archive, '-C', source, topFolder]);
  return archive;
}

test('both archive layouts install to nemo-speech/bin, replace a stale install, and delete the archive', async () => {
  const { installArchive } = require('../plugins/smart-dictation/native-assets');
  const fs = require('fs');
  for (const top of ['nemo-speech-0.1.0-linux-x86_64-cpu', 'nemo-speech']) {
    const root = tempDir();
    const archive = makeArchive(root, top);
    const installDir = join(root, '0.1.0-linux-x86_64-cpu');
    fs.mkdirSync(join(installDir, 'old-layout', 'bin'), { recursive: true });
    fs.writeFileSync(join(installDir, 'old-layout', 'bin', 'leftover'), 'x');
    await installArchive(archive, installDir, new AbortController().signal);
    assert.ok(fs.existsSync(join(installDir, 'nemo-speech', 'bin', 'nemo-speech')), top);
    assert.equal(fs.existsSync(join(installDir, 'old-layout')), false, 'the half-finished install is replaced');
    assert.equal(fs.existsSync(archive), false, 'the archive is deleted');
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
  }
});

test('a slow but steady download is not cut off by the idle timeout', async (t) => {
  const body = Buffer.alloc(10_000, 3);
  const hash = createHash('sha256').update(body).digest('hex');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': body.length });
    let sent = 0;
    const tick = setInterval(() => {
      res.write(body.subarray(sent, sent + 1000)); sent += 1000;
      if (sent >= body.length) { clearInterval(tick); res.end(); }
    }, 150);
    res.on('close', () => clearInterval(tick));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const path = join(tempDir(), 'steady');
  const started = Date.now();
  await download(`http://127.0.0.1:${server.address().port}/f`, path, hash, { bytes: body.length, idleMs: 600 });
  assert.ok(Date.now() - started > 900, 'the whole transfer took longer than the idle window');
  assert.deepEqual(readFileSync(path), body);
});

test('a resume that gets something other than the file keeps the partial download; a 416 starts over', async (t) => {
  const fs = require('fs');
  const body = Buffer.alloc(40_000, 5);
  const hash = createHash('sha256').update(body).digest('hex');
  let mode = 'portal';
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ range: req.headers.range || '', mode });
    if (mode === 'portal') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>sign in to Wi-Fi</html>'); }
    if (mode === 'htmlSameSize') { res.writeHead(200, { 'content-type': 'text/html', 'content-length': body.length }); return res.end(body); }
    if (mode === 'ignoreRange') { res.writeHead(200, { 'content-length': body.length }); return res.end(body); }
    if (mode === '416') { if (req.headers.range) { res.writeHead(416); return res.end(); } res.writeHead(200, { 'content-length': body.length }); return res.end(body); }
    res.writeHead(500); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/f`;
  const path = join(tempDir(), 'model');
  fs.writeFileSync(`${path}.part`, body.subarray(0, 25_000));
  const partSize = () => fs.statSync(`${path}.part`).size;

  await assert.rejects(download(url, path, hash, { bytes: body.length }), /partial file was kept/);
  assert.equal(partSize(), 25_000, 'a captive-portal page does not destroy the partial download');
  mode = 'htmlSameSize';
  await assert.rejects(download(url, path, hash, { bytes: body.length }), /partial file was kept/);
  assert.equal(partSize(), 25_000, 'a web page of the right length is not the file either');

  mode = 'ignoreRange';
  await download(url, path, hash, { bytes: body.length });
  assert.deepEqual(readFileSync(path), body, 'a server that ignores Range sends the whole file, which replaces the partial one');
  assert.equal(fs.existsSync(`${path}.part`), false);

  fs.rmSync(path); fs.rmSync(`${path}.verified`, { force: true });
  fs.writeFileSync(`${path}.part`, Buffer.alloc(10_000, 9));
  mode = '416'; requests.length = 0;
  await download(url, path, hash, { bytes: body.length });
  assert.deepEqual(readFileSync(path), body);
  assert.match(requests[0].range, /^bytes=10000-$/);
  assert.equal(requests[1].range, '', 'after the 416 it asks for the whole file');
});

test('two callers for one file share one download', async (t) => {
  const body = Buffer.alloc(30_000, 2);
  const hash = createHash('sha256').update(body).digest('hex');
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; setTimeout(() => res.end(body), 100); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const path = join(tempDir(), 'shared');
  const url = `http://127.0.0.1:${server.address().port}/f`;
  await Promise.all([download(url, path, hash, { bytes: body.length }), download(url, path, hash, { bytes: body.length })]);
  assert.equal(requests, 1, 'the second caller waits and reuses the verified file');
  assert.deepEqual(readFileSync(path), body);
});

test('the key is held back when the listener check cannot say, or the child has already exited', async (t) => {
  for (const [label, listenerCheck, exited] of [['unknown', async () => null, false], ['child gone', async () => true, true]]) {
    const track = {};
    const base = fakeSpawn({ track });
    const runtime = new SpeechRuntime({ dataDir: tempDir(), ensureAssets: async () => ({ binary: 'bin', model: 'model', metal: false }),
      spawn: (...args) => { const child = base(...args); if (exited) child.exitCode = 1; return child; }, listenerCheck });
    t.after(() => runtime.stop());
    const started = runtime.start();
    setTimeout(() => track.child.emit('close'), 600);
    await assert.rejects(started, /Speech runtime stopped/, label);
    assert.equal(track.modelProbes, 0, `${label}: no key was sent`);
  }
  if (process.platform === 'linux') {
    const { listensOnPort } = require('../plugins/smart-dictation/speech-runtime');
    const server = http.createServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const gone = require('child_process').spawn(process.execPath, ['-e', '0']);
    await new Promise((r) => gone.on('close', r));
    assert.equal(await listensOnPort(gone.pid, server.address().port), false, 'an exited child holds nothing');
  }
});
