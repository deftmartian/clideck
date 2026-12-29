const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { buildClient, swap } = require('../../tools/build-client');

const root = resolve(__dirname, '../..');

test('swap fails loudly when the pattern is absent', () => {
  assert.equal(swap('a<b>c', '<b>', 'X', 'tag'), 'aXc');
  assert.throws(() => swap('abc', '<b>', 'X', 'the b tag'), /the b tag not found/);
});

test('the client build copies tracked files only, skips README screenshots and bundles mermaid', { timeout: 120_000 }, async (t) => {
  const stray = join(root, 'public', 'stray-untracked-scratch.txt');
  const base = join(root, 'dist'); mkdirSync(base, { recursive: true });
  const out = mkdtempSync(join(base, '.build-test-'));
  writeFileSync(stray, 'scratch');
  t.after(() => { rmSync(stray, { force: true }); rmSync(out, { recursive: true, force: true }); });
  await buildClient(out);
  assert.ok(!existsSync(join(out, 'stray-untracked-scratch.txt')), 'an untracked file in public/ is not copied');
  assert.deepEqual(readdirSync(out).filter(name => /^clideck-.*\.png$/.test(name)), [], 'README screenshots are not shipped');
  assert.ok(existsSync(join(out, 'apple-touch-icon.png')), 'app icons still are');
  assert.ok(existsSync(join(out, 'vendor', 'mermaid.js')), 'mermaid is built into vendor/');
  const mermaidBundle = readFileSync(join(out, 'vendor', 'mermaid.js'), 'utf8');
  const mermaidVersion = JSON.parse(readFileSync(join(root, 'node_modules', 'mermaid', 'package.json'), 'utf8')).version;
  assert.ok(mermaidBundle.includes(`"${mermaidVersion}"`) && mermaidBundle.includes('window.mermaid='), `the bundle ships mermaid ${mermaidVersion} on window.mermaid`);
});
