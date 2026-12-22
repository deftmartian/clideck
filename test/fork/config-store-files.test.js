const test = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { ConfigStore } = require('../../src/config-store');

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-config-files-'));
  t.after(() => { try { chmodSync(join(dir, 'config.json'), 0o600); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('recover archives a config.json that cannot be read', { skip: process.getuid?.() === 0 && 'root can read any file' }, (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{"prompts":[]}');
  chmodSync(join(dir, 'config.json'), 0o000);
  const store = new ConfigStore({ dataDir: dir });
  assert.equal(store.recoveryStatus().reason, 'unreadable');
  const result = store.recover();
  assert.equal(result.recovered, true);
  assert.match(result.preserved, /config\.json\.rejected-/);
  assert.equal(existsSync(result.preserved), true);
  assert.equal(store.recoveryStatus(), null);
  assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).projects.length, 0);
});

test('a failed recovery puts the original config.json back', (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{broken');
  const store = new ConfigStore({ dataDir: dir });
  store.replace = () => { throw new Error('disk full'); };
  assert.throws(() => store.recover(), /disk full/);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{broken');
  assert.equal(readdirSync(dir).some((name) => name.includes('rejected')), false);
  assert.equal(store.recoveryStatus().reason, 'malformed_json');
});

test('saving settings keeps a symlinked config.json a symlink and updates its target', (t) => {
  const dir = directory(t);
  const target = join(dir, 'dotfiles-config.json');
  writeFileSync(target, '{}');
  symlinkSync(target, join(dir, 'config.json'));
  const store = new ConfigStore({ dataDir: dir });
  store.update({ defaultCwd: '/work' });
  assert.equal(lstatSync(join(dir, 'config.json')).isSymbolicLink(), true);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).defaultCwd, '/work');
  assert.equal(readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
});

test('recovering a symlinked config copies it and leaves the link in place', (t) => {
  const dir = directory(t);
  const target = join(dir, 'dotfiles-config.json');
  writeFileSync(target, '{broken');
  symlinkSync(target, join(dir, 'config.json'));
  const store = new ConfigStore({ dataDir: dir });
  const result = store.recover();
  assert.equal(readFileSync(result.preserved, 'utf8'), '{broken');
  assert.equal(lstatSync(join(dir, 'config.json')).isSymbolicLink(), true);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).projects.length, 0);
});

test('recover never moves config.json: a failing chmod still leaves the config and an archive', (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{broken');
  const store = new ConfigStore({ dataDir: dir, chmod: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } });
  const inPlace = [];
  const replace = store.replace.bind(store);
  store.replace = (document) => { inPlace.push(existsSync(join(dir, 'config.json'))); return replace(document); };
  const result = store.recover();
  assert.deepEqual(inPlace, [true], 'config.json is never renamed away before the replacement is written');
  assert.equal(readFileSync(result.preserved, 'utf8'), '{broken');
  assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).projects.length, 0);
  assert.equal(new ConfigStore({ dataDir: dir }).recoveryStatus(), null);
});

test('recover leaves the original in place when any step fails', (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{broken');
  const store = new ConfigStore({ dataDir: dir });
  const link = (from) => { assert.equal(from, join(dir, 'config.json')); throw new Error('link failed'); };
  store.link = link;
  store.replace = () => { throw new Error('disk full'); };
  assert.throws(() => store.recover(), /disk full/);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{broken');
  assert.equal(readdirSync(dir).some((name) => name.includes('rejected')), false);
});

test('an unreadable config is archived by link while config.json stays until the replace', { skip: process.getuid?.() === 0 && 'root can read any file' }, (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{"prompts":[]}');
  chmodSync(join(dir, 'config.json'), 0o000);
  const store = new ConfigStore({ dataDir: dir });
  const seen = [];
  const replace = store.replace.bind(store);
  store.replace = (document) => { seen.push(existsSync(join(dir, 'config.json'))); return replace(document); };
  const result = store.recover();
  assert.deepEqual(seen, [true]);
  chmodSync(result.preserved, 0o600);
  assert.equal(readFileSync(result.preserved, 'utf8'), '{"prompts":[]}');
});

test('an unreadable symlinked config is archived as its real bytes, not as a second symlink', { skip: process.getuid?.() === 0 && 'root can read any file' }, (t) => {
  const dir = directory(t);
  const target = join(dir, 'dotfiles-config.json');
  writeFileSync(target, '{"prompts":[],"original":true}');
  chmodSync(target, 0o000);
  t.after(() => { try { chmodSync(target, 0o600); } catch {} });
  symlinkSync(target, join(dir, 'config.json'));
  const store = new ConfigStore({ dataDir: dir });
  assert.equal(store.recoveryStatus().reason, 'unreadable');
  const result = store.recover();
  assert.equal(lstatSync(result.preserved).isSymbolicLink(), false);
  chmodSync(result.preserved, 0o600);
  assert.equal(readFileSync(result.preserved, 'utf8'), '{"prompts":[],"original":true}');
  assert.equal(lstatSync(join(dir, 'config.json')).isSymbolicLink(), true);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).projects.length, 0);
});

test('a config that cannot be copied or linked gives a clear message and changes nothing', { skip: process.getuid?.() === 0 && 'root can read any file' }, (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, 'config.json'), '{"prompts":[]}');
  chmodSync(join(dir, 'config.json'), 0o000);
  const store = new ConfigStore({ dataDir: dir });
  store.link = () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); };
  assert.throws(() => store.recover(), (error) => error.code === 'config_recovery_required' && /another user.*sudo.*Nothing was changed/s.test(error.message));
  assert.equal(readdirSync(dir).some((name) => name.includes('rejected')), false);
  assert.equal(store.recoveryStatus().reason, 'unreadable');
});
