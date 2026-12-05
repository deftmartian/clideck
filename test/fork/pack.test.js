const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, rmSync, symlinkSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');

// The npm package ships src/ and dist/public/, not public/. Anything in src/ that requires a client file by
// repository path works in a checkout and fails to load from an installed package.
test('the packed tarball loads the engine', { timeout: 120_000 }, (t) => {
  if (!existsSync(join(root, 'dist', 'public', 'js'))) return t.skip('dist/ is not built (npm run build:client)');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { cwd: root, stdio: 'pipe' });
  const tarball = readdirSync(dir).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'npm pack produced a tarball');
  execFileSync('tar', ['-xzf', join(dir, tarball), '-C', dir]);
  // Dependencies come from the checkout; the code under test is the extracted package.
  symlinkSync(join(root, 'node_modules'), join(dir, 'package', 'node_modules'));
  const out = execFileSync(process.execPath, ['-e', "require('./src/server.js'); require('./src/fork/server-capture.js'); console.log('loaded')"],
    { cwd: join(dir, 'package'), encoding: 'utf8', env: { ...process.env, CLIDECK_PORT: '' } });
  assert.match(out, /loaded/);
});
