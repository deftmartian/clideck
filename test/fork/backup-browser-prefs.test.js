// Fork browser preferences ride in backups: each in its own section, each validated, and a restore of one
// section leaves the others alone. (Tab-group layouts are deliberately absent: they name documents.)
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');
const { createBackup, parseBackup, restoreBackup } = require('../../src/backup');

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-backup-prefs-'));
  mkdirSync(join(dataDir, 'bundled'));
  const server = new HeadlessServer({ dataDir, port: 0, bundledPluginsDir: join(dataDir, 'bundled') });
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return server;
}
const select = (settings) => ({ settings, projects: [], sessions: [] });
const PREFS = {
  'clideck.previewPlacement': 'beside', 'clideck.codeWrap': '1', 'clideck.changesMode': 'split',
  'clideck.changesWrap': '0', 'clideck.changesFileTree': '1', 'clideck.filesDock.hidden': '1',
  'clideck.readAlong': 'off', 'clideck.tasks.sort': '{"key":"name","dir":"desc"}',
};

test('fork browser preferences are saved and restored by section', (t) => {
  const server = fixture(t);
  const backup = createBackup(server, { ...PREFS, 'clideck.groups.s1': '{"x":1}' });
  assert.equal(JSON.stringify(backup).includes('clideck.groups'), false);
  const appearance = restoreBackup(server, backup, select(['appearance'])).browser;
  assert.deepEqual(Object.keys(appearance).sort(), ['clideck.changesFileTree', 'clideck.changesMode', 'clideck.changesWrap', 'clideck.codeWrap', 'clideck.filesDock.hidden', 'clideck.previewPlacement']);
  assert.equal(appearance['clideck.changesFileTree'], '1', 'the Changes file list layout (Tree) is restored');
  const behavior = restoreBackup(server, backup, select(['behavior'])).browser;
  assert.deepEqual(Object.keys(behavior).sort(), ['clideck.readAlong', 'clideck.tasks.sort']);
  assert.equal(behavior['clideck.tasks.sort'], PREFS['clideck.tasks.sort']);
});

test('fork browser preferences are validated', (t) => {
  const server = fixture(t);
  for (const [key, bad] of [['clideck.previewPlacement', 'agent'], ['clideck.codeWrap', 'yes'], ['clideck.changesMode', 'wide'], ['clideck.changesFileTree', 'tree'],
    ['clideck.readAlong', 'on'], ['clideck.tasks.sort', '{"key":"x","dir":"sideways"}'], ['clideck.tasks.sort', 'nope']]) {
    assert.throws(() => createBackup(server, { [key]: bad }), /Invalid browser preference|Invalid/, key);
  }
  const backup = createBackup(server, PREFS);
  backup.settings.appearance.browser['clideck.codeWrap'] = '<x>';
  assert.throws(() => parseBackup(backup), /Invalid browser preference/);
});

test('the Trim & Copy shortcut is saved in the behavior section and validated', (t) => {
  const server = fixture(t);
  const backup = createBackup(server, { 'clideck.trimCopyShortcut': 'Ctrl+Alt+KeyX', 'clideck.codeWrap': '1' });
  assert.equal(restoreBackup(server, backup, select(['behavior'])).browser['clideck.trimCopyShortcut'], 'Ctrl+Alt+KeyX');
  assert.equal('clideck.trimCopyShortcut' in restoreBackup(server, backup, select(['appearance'])).browser, false);
  assert.equal(restoreBackup(server, createBackup(server, { 'clideck.trimCopyShortcut': '' }), select(['behavior'])).browser['clideck.trimCopyShortcut'], '');
  assert.equal(restoreBackup(server, createBackup(server, { 'clideck.trimCopyShortcut': 'F8' }), select(['behavior'])).browser['clideck.trimCopyShortcut'], 'F8');
  for (const bad of ['KeyX', 'Shift+KeyX', 'Ctrl+', 'Super+KeyX', 'Ctrl+Alt+<b>']) assert.throws(() => createBackup(server, { 'clideck.trimCopyShortcut': bad }), /Invalid/, bad);
});
