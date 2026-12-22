const { createReadStream, existsSync } = require('fs');
const { pipeline } = require('stream');
const { readFile, stat } = require('fs/promises');
const { dirname, extname, resolve, sep } = require('path');

const staged = resolve(__dirname, '../dist/public');
const PUBLIC_DIR = existsSync(resolve(staged, 'index.html')) ? staged : resolve(__dirname, '../public');
// Fork: under CLIDECK_OFFLINE the browser half of CliDeck may only talk to the engine's own origin.
function offlineHeaders() {
  const guard = require('./network-guard');
  return guard.offline() ? { 'Content-Security-Policy': guard.OFFLINE_CSP } : {};
}
// Fork: the xterm packages are build-time inputs. tools/build-client.js stages them (and the esbuild-built mermaid)
// under dist/public/vendor, and that staged copy is what an installed package serves. Only a source checkout without
// a staged build falls back to node_modules, resolved on first use so a production install without them still starts.
// /vendor/mermaid.js has no node_modules fallback: mermaid's prebuilt bundle embeds its own DOMPurify, so it is only
// served from the esbuild build, which ships the lockfile's copy.
let vendorFiles = null;
function resolveOptional(specifier) { try { return require.resolve(specifier); } catch { return null; } }
function getVendorFiles() {
  if (vendorFiles) return vendorFiles;
  vendorFiles = new Map();
  const xterm = resolveOptional('@xterm/xterm');
  const webgl = resolveOptional('@xterm/addon-webgl');
  const unicode = resolveOptional('@xterm/addon-unicode11');
  if (xterm) {
    vendorFiles.set('/vendor/xterm.js', xterm);
    vendorFiles.set('/vendor/xterm.css', resolve(dirname(xterm), '../css/xterm.css'));
  }
  if (webgl) vendorFiles.set('/vendor/xterm-webgl.js', webgl);
  if (unicode) vendorFiles.set('/vendor/addon-unicode11.js', unicode);
  return vendorFiles;
}
const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'],
  ['.wasm', 'application/wasm'],
  ['.onnx', 'application/octet-stream'],
  ['.bin', 'application/octet-stream'],
  ['.woff2', 'font/woff2'],
  ['.mp3', 'audio/mpeg'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.pdf', 'application/pdf'],
  ['.svg', 'image/svg+xml'],
]);

function publicFile(pathname, root = PUBLIC_DIR) {
  const relativePath = pathname === '/' ? 'index.html' : `.${pathname}`;
  const filePath = resolve(root, relativePath);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) return null;
  return filePath;
}

// publicDir lets a test serve a fixture tree; the engine always serves the staged build or public/.
async function serveStatic(req, res, { uiVersion, publicDir = PUBLIC_DIR } = {}) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  const staged = publicFile(pathname, publicDir);
  const filePath = (staged && existsSync(staged) ? staged : getVendorFiles().get(pathname)) || staged;
  const contentType = filePath && CONTENT_TYPES.get(extname(filePath));
  if (!filePath || !contentType) {
    res.writeHead(404).end();
    return;
  }

  try {
    const isIndex = filePath === resolve(publicDir, 'index.html');
    const injectVersion = isIndex && uiVersion;
    const accepted = new Map(String(req.headers['accept-encoding'] || '').toLowerCase().split(',').map(part => {
      const [name, ...params] = part.trim().split(';');
      const quality = params.find(param => param.trim().startsWith('q='));
      return [name.trim(), quality ? Number(quality.trim().slice(2)) : 1];
    }));
    const quality = name => accepted.get(name) ?? accepted.get('*') ?? 0;
    // index.html gets the UI-version meta injected below, so it is always served uncompressed.
    const encoding = injectVersion ? '' : ['br', 'gzip'].filter(name => quality(name) > 0
      && existsSync(filePath + (name === 'br' ? '.br' : '.gz')))
      .sort((a, b) => quality(b) - quality(a))[0] || '';
    let body = await readFile(encoding ? filePath + (encoding === 'br' ? '.br' : '.gz') : filePath);
    if (injectVersion) {
      try {
        // Capture the page's own identity; reconnect config is not its baseline.
        const { version } = await uiVersion({ fresh: true });
        if (typeof version === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(version)) {
          body = body.toString('utf8').replace('<head>', `<head>\n<meta name="clideck-ui-version" content="${version}">`);
        }
      } catch { /* Version discovery must never prevent the interface loading. */ }
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': /^\/(build\/[a-zA-Z0-9_-]+-[A-Z0-9]{8}|vendor\/code\/chunk-[A-Z0-9]{8})\.js$/.test(pathname) ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Vary': 'Accept-Encoding',
      ...(encoding && { 'Content-Encoding': encoding }),
      'X-Content-Type-Options': 'nosniff',
      ...offlineHeaders(),
    }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}

async function servePluginStatic(req, res, pluginManager) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return true;
  }
  const match = pathname.match(/^\/plugins\/([a-z][a-z0-9-]{0,62})\/(client\.js|public\/.+)$/);
  if (!match) return false;
  const filePath = pluginManager?.assetPath(match[1], match[2]);
  const contentType = filePath && CONTENT_TYPES.get(extname(filePath));
  if (!filePath || !contentType) {
    res.writeHead(404).end();
    return true;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('Not a file.');
    if (!info.size && !req.headers.range) {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        ...offlineHeaders(),
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Accept-Ranges': 'bytes',
        'Content-Length': 0,
      }).end();
      return true;
    }
    const range = req.headers.range && String(req.headers.range).match(/^bytes=(\d*)-(\d*)$/);
    let start = 0;
    let end = info.size - 1;
    if (req.headers.range) {
      if (!range || (!range[1] && !range[2])) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
        return true;
      }
      if (!range[1]) start = Math.max(0, info.size - Number(range[2]));
      else {
        start = Number(range[1]);
        if (range[2]) end = Number(range[2]);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < 0 || start >= info.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
        return true;
      }
      end = Math.min(end, info.size - 1);
    }
    const partial = Boolean(req.headers.range);
    res.writeHead(partial ? 206 : 200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...offlineHeaders(),
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      ...(partial && { 'Content-Range': `bytes ${start}-${end}/${info.size}` }),
    });
    // pipeline closes the file when the client goes away or the read fails; a bare pipe() would leak the descriptor.
    pipeline(createReadStream(filePath, { start, end }), res, () => {});
  } catch {
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  }
  return true;
}

module.exports = { publicFile, CONTENT_TYPES, servePluginStatic, serveStatic };
