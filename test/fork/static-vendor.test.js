const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');

// The xterm packages and mermaid are build inputs (devDependencies). An installed package serves the copies staged in
// dist/public/vendor, so src/static.js must load, and serve them, with none of those packages installed.
test('static.js loads and serves the staged vendor files without the build-time packages', (t) => {
  if (!existsSync(join(root, 'dist', 'public', 'vendor', 'mermaid.js'))) return t.skip('dist/ is not built (npm run build:client)');
  const script = `
    const Module = require('node:module');
    const original = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (/^(@xterm\\/|mermaid)/.test(request)) { const error = new Error('blocked ' + request); error.code = 'MODULE_NOT_FOUND'; throw error; }
      return original.call(this, request, ...rest);
    };
    const { serveStatic } = require('./src/static');
    const get = async (path) => {
      const res = { status: 0, chunks: [], writeHead(code) { this.status = code; return this; }, end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.done(); },
        write(chunk) { this.chunks.push(Buffer.from(chunk)); return true; }, setHeader() {}, on() { return this; }, once() { return this; }, emit() {} };
      await new Promise((resolve) => { res.done = resolve; Promise.resolve(serveStatic({ url: path, headers: {}, method: 'GET' }, res, {})).then(() => setTimeout(resolve, 200)); });
      return res.status;
    };
    (async () => { console.log(JSON.stringify([await get('/vendor/mermaid.js'), await get('/vendor/xterm-webgl.js')])); process.exit(0); })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', env: { ...process.env, CLIDECK_PORT: '' } });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), [200, 200]);
});

test('the served mermaid bundle is the esbuild build of the locked mermaid version', (t) => {
  const bundle = join(root, 'dist', 'public', 'vendor', 'mermaid.js');
  if (!existsSync(bundle)) return t.skip('dist/ is not built (npm run build:client)');
  const source = readFileSync(bundle, 'utf8');
  assert.ok(!source.includes('3.4.12'), 'the prebuilt dist/mermaid.min.js embeds DOMPurify 3.4.12');
  const locked = JSON.parse(readFileSync(join(root, 'node_modules', 'mermaid', 'package.json'), 'utf8')).version;
  assert.ok(source.includes(`"${locked}"`) && source.includes('window.mermaid='), `bundle embeds locked mermaid ${locked}`);
});
