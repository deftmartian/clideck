// Fork: the plugin hotkey defaults moved off bare F-keys onto the Ctrl+Alt layer. The plugin manager saves a
// plugin's whole settings on any change, so an install that ever changed another setting has the old default
// stored. A one-time migration (src/fork/plugin-shortcut-migration.js) moves a stored value that is exactly the old
// default to the new one; any other stored value stays, and it runs once.
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ConfigStore } = require('../../src/config-store');
const { PluginManager } = require('../../src/plugin-manager');
const { migrateShortcutDefaults, SHORTCUT_MIGRATION_MARKER } = require('../../src/fork/plugin-shortcut-migration');

const dirFor = () => mkdtempSync(join(tmpdir(), 'clideck-key-defaults-'));
const open = async (dataDir) => {
  const manager = new PluginManager({ dataDir, configStore: new ConfigStore({ dataDir }), log: () => {} });
  await manager.start();
  return manager;
};
const shortcuts = (manager) => Object.fromEntries(manager.snapshot().map((p) => [p.id, p.values.shortcut]));
// What an older build left behind: the whole resolved settings, old default included, saved by an unrelated change.
const seedOld = (dataDir, plugins) => { const store = new ConfigStore({ dataDir }); store.update({ plugins }); };
const settings = (shortcut, extra = {}) => ({ enabled: true, settings: { shortcut, ...extra } });

test('fresh installs get the Ctrl+Alt defaults', async (t) => {
  const manager = await open(dirFor());
  t.after(() => manager.close());
  const found = shortcuts(manager);
  assert.equal(found['smart-dictation'], 'Ctrl+Alt+KeyM');
  assert.equal(found.supertonic, 'Ctrl+Alt+KeyR');
});

test('an old default saved by an unrelated settings change moves to the new default', async (t) => {
  const dataDir = dirFor();
  seedOld(dataDir, { supertonic: settings('F5', { quality: 7 }), 'smart-dictation': settings('F4') });
  const manager = await open(dataDir);
  t.after(() => manager.close());
  const found = shortcuts(manager);
  assert.equal(found.supertonic, 'Ctrl+Alt+KeyR');
  assert.equal(found['smart-dictation'], 'Ctrl+Alt+KeyM');
  assert.equal(manager.snapshot().find((p) => p.id === 'supertonic').values.quality, 7, 'other settings are untouched');
});

test('any other stored shortcut is a choice and stays, including a cleared one', async (t) => {
  const dataDir = dirFor();
  seedOld(dataDir, { supertonic: settings('Ctrl+Alt+KeyU'), 'smart-dictation': settings('') });
  const manager = await open(dataDir);
  t.after(() => manager.close());
  const found = shortcuts(manager);
  assert.equal(found.supertonic, 'Ctrl+Alt+KeyU');
  assert.equal(found['smart-dictation'], '');
});

test('the migration runs once: a shortcut set to F4 or F5 afterwards survives restarts', async (t) => {
  const dataDir = dirFor();
  seedOld(dataDir, { supertonic: settings('F5') });
  const first = await open(dataDir);
  assert.equal(shortcuts(first).supertonic, 'Ctrl+Alt+KeyR');
  await first.updateSettings('supertonic', { shortcut: 'F5' });
  await first.updateSettings('smart-dictation', { shortcut: 'F4' });
  await first.close();
  const second = await open(dataDir);
  t.after(() => second.close());
  const found = shortcuts(second);
  assert.equal(found.supertonic, 'F5');
  assert.equal(found['smart-dictation'], 'F4');
  assert.equal(existsSync(join(dataDir, SHORTCUT_MIGRATION_MARKER)), true);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).forkMigrations, undefined, 'the marker is not a config key');
});

test('a config held for recovery is neither changed nor marked', () => {
  const dataDir = dirFor();
  const store = { get: () => ({ plugins: { supertonic: settings('F5') } }), update() { throw new Error('held'); } };
  assert.deepEqual(migrateShortcutDefaults(store, dataDir), []);
  assert.equal(existsSync(join(dataDir, SHORTCUT_MIGRATION_MARKER)), false);
});

test('no plugin default shortcut, and not the Trim & Copy default, takes one of the fixed window chords (Ctrl+Alt+P is file search)', async (t) => {
  const { FIXED_CHORDS, TRIM_COPY_DEFAULT } = await import(require('node:url').pathToFileURL(join(__dirname, '..', '..', 'public', 'js', 'fork-keys.js')).href);
  assert.equal(FIXED_CHORDS.fileSearch, 'Ctrl+Alt+KeyP');
  const fixed = Object.values(FIXED_CHORDS);
  assert.equal(new Set(fixed).size, fixed.length, 'the fixed chords are distinct');
  const manager = await open(dirFor());
  t.after(() => manager.close());
  const defaults = [TRIM_COPY_DEFAULT, ...Object.values(shortcuts(manager))].filter(Boolean);
  assert.ok(defaults.length >= 3);
  for (const chord of defaults) assert.ok(!fixed.includes(chord), `${chord} is a fixed chord`);
});
