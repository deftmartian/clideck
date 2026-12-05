const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer, get } = require('http');
const { gzipSync } = require('zlib');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../src/server');

test('server exposes the app and xterm runtime assets', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-static-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { httpUrl } = await server.listen();

  const app = await fetch(`${httpUrl}/`);
  assert.equal(app.status, 200);
  assert.match(app.headers.get('content-type'), /^text\/html/);

  const xterm = await fetch(`${httpUrl}/vendor/xterm.js`);
  assert.equal(xterm.status, 200);
  assert.match(xterm.headers.get('content-type'), /^text\/javascript/);

  const unicode = await fetch(`${httpUrl}/vendor/addon-unicode11.js`);
  assert.equal(unicode.status, 200);
  assert.match(unicode.headers.get('content-type'), /^text\/javascript/);
  assert.equal(await unicode.text(), readFileSync(require.resolve('@xterm/addon-unicode11'), 'utf8'));
  const html = await app.text();
  const addonScript = html.indexOf('src="/vendor/addon-unicode11.js"');
  // The fork serves the staged build when present: xterm is bundled and app.js becomes /build/app-<hash>.js.
  assert.ok(addonScript > html.indexOf('src="/vendor/xterm.js"'));
  assert.ok(addonScript >= 0 && addonScript < html.indexOf('<script type="module"'));

  const sound = await fetch(`${httpUrl}/fx/default-beep.mp3`);
  assert.equal(sound.status, 200);
  assert.equal(sound.headers.get('content-type'), 'audio/mpeg');

  const lexicon = await fetch(`${httpUrl}/plugins/supertonic/public/tts_normalization_lexicon.txt`);
  assert.equal(lexicon.status, 200);
  assert.match(lexicon.headers.get('content-type'), /^text\/plain/);
  assert.match(await lexicon.text(), /^# input \| replacement \| language/m);

  const voicePreview = await fetch(`${httpUrl}/plugins/supertonic/public/voices/female-1-preview.mp3`);
  assert.equal(voicePreview.status, 200);
  assert.equal(voicePreview.headers.get('content-type'), 'audio/mpeg');
  assert.ok((await voicePreview.arrayBuffer()).byteLength > 10_000);
});

// serveStatic gets an explicit public tree, so both layouts are tested whatever build is on disk.
async function withPublicTree(context, files) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-static-tree-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  const { serveStatic } = require('../src/static');
  const server = createServer((req, res) => serveStatic(req, res, { publicDir: dir }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('a staged tree serves its mermaid bundle; a tree without one answers 404 (no node_modules fallback)', async (context) => {
  const staged = await withPublicTree(context, { 'index.html': '<html></html>', 'vendor/mermaid.js': 'export {}' });
  const bare = await withPublicTree(context, { 'index.html': '<html></html>' });
  const hit = await fetch(`${staged}/vendor/mermaid.js`);
  assert.equal(hit.status, 200);
  assert.match(hit.headers.get('content-type'), /^text\/javascript/);
  assert.equal((await fetch(`${bare}/vendor/mermaid.js`)).status, 404);
});

test('Accept-Encoding with whitespace before ";" still negotiates the gzip sibling', async (context) => {
  const css = 'body { color: red }';
  const base = await withPublicTree(context, { 'index.html': '<html></html>', 'css/app.css': css, 'css/app.css.gz': gzipSync(css) });
  const encoding = await new Promise((resolve, reject) => {
    get(`${base}/css/app.css`, { headers: { 'Accept-Encoding': ' gzip ; q=0.8 , br ; q=0 ' } }, (res) => {
      res.resume();
      resolve(res.headers['content-encoding']);
    }).on('error', reject);
  });
  assert.equal(encoding, 'gzip');
});
