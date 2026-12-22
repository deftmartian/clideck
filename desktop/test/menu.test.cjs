const test = require('node:test');
const assert = require('node:assert/strict');
const { menuTemplate } = require('../lib/menu.cjs');

const noop = () => {};
const build = mac => menuTemplate({ mac, action: noop, quit: noop, closeWindow: noop, systemLink: noop, showLogs: noop });
// Top-level entries count too: a `{ role: 'windowMenu' }` there expands inside Electron into Close (Ctrl+W) and Minimize.
const items = template => [...template, ...template.flatMap(top => top.submenu || [])];

const CONTAINER_ROLES = ['windowMenu', 'editMenu', 'viewMenu', 'fileMenu', 'appMenu'];
const ROLE_ACCELERATORS = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'reload', 'forceReload', 'close', 'minimize',
  'resetZoom', 'zoomIn', 'zoomOut', 'quit'];
const SESSION_KEYS = ['Ctrl+Tab', 'Ctrl+Shift+Tab'];

test('off macOS no menu item registers a Ctrl chord a terminal needs', () => {
  const all = items(build(false));
  // A container role (windowMenu...) expands inside Electron into items with their own accelerators, out of this test's sight.
  assert.deepEqual(all.filter(item => CONTAINER_ROLES.includes(item.role)), [], 'no container role off macOS');
  // The effective accelerator of an item: its own, or the one its role would register (unless registration is switched off).
  const effective = all.filter(item => item.accelerator || (ROLE_ACCELERATORS.includes(item.role) && item.registerAccelerator !== false));
  // Settings keeps Ctrl+, and next/previous session keep Ctrl+Tab: no shell binds them.
  assert.deepEqual(effective.map(item => item.accelerator).sort(), ['CmdOrCtrl+,', ...SESSION_KEYS].sort());
  for (const chord of ['W', 'N', 'F', 'Y', 'J', 'Q', 'M']) {
    assert.ok(!all.some(item => item.accelerator === `CmdOrCtrl+${chord}`), `Ctrl+${chord} stays with the page`);
  }
});

test('on macOS the menu keeps its accelerators', () => {
  const accelerators = items(build(true)).map(item => item.accelerator).filter(Boolean);
  for (const chord of ['CmdOrCtrl+W', 'CmdOrCtrl+N', 'CmdOrCtrl+F', 'CmdOrCtrl+Y', 'CmdOrCtrl+J', 'CmdOrCtrl+Q', 'CmdOrCtrl+,']) {
    assert.ok(accelerators.includes(chord), chord);
  }
});

test('the desktop version follows the engine package and the builder switches off the Node entry points', () => {
  assert.equal(require('../package.json').version, require('../../package.json').version);
  const builder = require('../builder.cjs');
  assert.equal(builder.extraMetadata.version, require('../../package.json').version);
  assert.equal(builder.electronFuses.runAsNode, false);
  assert.equal(builder.electronFuses.enableNodeOptionsEnvironmentVariable, false);
  assert.equal(builder.electronFuses.enableNodeCliInspectArguments, false);
  assert.equal(builder.electronFuses.onlyLoadAppFromAsar, true);
});
