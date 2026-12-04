// Fork: the plugin hotkey defaults moved off bare F-keys onto the Ctrl+Alt layer. A shortcut a user saved
// (including the old F4 and F5) keeps working, across a restart too; only an untouched setting follows the new default.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ConfigStore } = require('../../src/config-store');
const { PluginManager } = require('../../src/plugin-manager');

const dirFor = () => mkdtempSync(join(tmpdir(), 'clideck-key-defaults-'));
const open = async (dataDir) => {
  const manager = new PluginManager({ dataDir, configStore: new ConfigStore({ dataDir }), log: () => {} });
  await manager.start();
  return manager;
};
const shortcuts = (manager) => Object.fromEntries(manager.snapshot().map((p) => [p.id, p.values.shortcut]));

test('fresh installs get the Ctrl+Alt defaults', async (t) => {
  const manager = await open(dirFor());
  t.after(() => manager.close());
  const found = shortcuts(manager);
  assert.equal(found['smart-dictation'], 'Ctrl+Alt+KeyM');
  assert.equal(found.supertonic, 'Ctrl+Alt+KeyR');
});

test('a saved F4 or F5 override survives a restart and a manager rebuild', async (t) => {
  const dataDir = dirFor();
  const first = await open(dataDir);
  await first.updateSettings('smart-dictation', { shortcut: 'F4' });
  await first.updateSettings('supertonic', { shortcut: 'F5' });
  await first.close();
  const second = await open(dataDir);
  t.after(() => second.close());
  const found = shortcuts(second);
  assert.equal(found['smart-dictation'], 'F4');
  assert.equal(found.supertonic, 'F5');
});
