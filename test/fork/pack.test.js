const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, readdirSync } = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');

const root = resolve(__dirname, '../..');

// The npm package ships src/ and dist/public/, not public/. Anything in src/ that requires a client file by
// repository path works in a checkout and fails to load from an installed package.
test('the packed tarball loads the engine', { timeout: 120_000 }, (t) => {
  if (!existsSync(join(root, 'dist', 'public', 'js'))) return t.skip('dist/ is not built (npm run build:client)');
  // About 60 MB is unpacked: keep it on disk under dist/ (gitignored), not in RAM-backed tmp.
  const dir = mkdtempSync(join(root, 'dist', '.pack-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { cwd: root, stdio: 'pipe' });
  const tarball = readdirSync(dir).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'npm pack produced a tarball');
  execFileSync('tar', ['-xzf', join(dir, tarball), '-C', dir]);
  // Production dependencies only: link just the packages `npm ls --omit=dev` lists, so a require of a build-time
  // package (mermaid, @xterm/xterm, an addon) from the installed code fails here instead of on a user's machine.
  const listed = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable', '--long=false'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').filter((path) => path && path !== root);
  assert.ok(listed.length > 0 && listed.length < 20, `a small production tree (${listed.length})`);
  mkdirSync(join(dir, 'package', 'node_modules'));
  for (const path of listed) {
    const name = relative(join(root, 'node_modules'), path);
    if (name.startsWith('..') || name.includes('node_modules')) continue;   // only top-level installs are linked
    if (name.includes('/')) mkdirSync(join(dir, 'package', 'node_modules', dirname(name)), { recursive: true });
    symlinkSync(path, join(dir, 'package', 'node_modules', name));
  }
  const script = `
    const { HeadlessServer } = require('./src/server'); require('./src/fork/server-capture.js');
    (async () => {
      const server = new HeadlessServer({ port: 0, dataDir: process.argv[1] });
      await server.listen();
      const base = 'http://127.0.0.1:' + server.port;
      const codes = [];
      for (const file of ['mermaid.js', 'xterm-webgl.js', 'addon-unicode11.js', 'xterm.css']) codes.push((await fetch(base + '/vendor/' + file)).status);
      await server.close();
      console.log('loaded ' + codes.join(','));
      process.exit(0);
    })();`;
  const data = mkdtempSync(join(dir, 'data-'));
  const out = execFileSync(process.execPath, ['-e', script, data], { cwd: join(dir, 'package'), encoding: 'utf8', env: { ...process.env, CLIDECK_PORT: '' } });
  assert.match(out, /loaded 200,200,200,200/);
});
