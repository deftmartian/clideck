// IT — the Trim & Copy shortcut is remappable in Settings > Behavior, stored per browser, and included in backups.
import assert from 'node:assert/strict';
import { installFakeDom } from './fakedom.mjs';
installFakeDom();
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Linux x86_64', clipboard: { writeText: async () => {} } } });
Object.defineProperty(localStorage, 'length', { get: () => Object.keys(localStorage._s).length });
localStorage.key = (i) => Object.keys(localStorage._s)[i] ?? null;
for (const id of ['settings-btn', 'theme-btn']) { const el = document.createElement('button'); el.id = id; document.body.append(el); }
const hk = await import('../public/js/ui/hotkeys.js');
const keys = await import('../public/js/fork-keys.js');
const { openSettings, closeSettings } = await import('../public/js/ui/settings.js');
const { collectBrowserPrefs, applyBrowserPrefs } = await import('../public/js/ui/backup-restore.js');
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS ' + name); };
const kev = (code, mods = {}) => ({ code, key: code.replace(/^Key/, '').toLowerCase(), ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {}, ...mods });
const section = () => document.querySelector('[data-sec="behavior"]');
const recorder = () => section().querySelector('.plg-shortcut-record');
const shown = () => section().querySelector('.plg-shortcut-keys').textContent;
const state = () => section().querySelector('.plg-shortcut-state').textContent;
const record = (event) => { if (recorder().getAttribute('aria-pressed') !== 'true') recorder()._fire('click'); recorder()._fire('keydown', event); };

openSettings();
check('Behavior lists the Trim & Copy shortcut at its default', () => { assert.equal(shown(), 'Ctrl + Alt + X'); assert.equal(localStorage.getItem('clideck.trimCopyShortcut'), null); });
check('a function key can be recorded, which keeps an old F8 habit', () => { record(kev('F8')); assert.equal(keys.trimCopyShortcut(), 'F8'); });
check('a plain letter is refused, so typing is never swallowed', () => { record(kev('KeyQ')); assert.match(state(), /Add Control/); assert.equal(keys.trimCopyShortcut(), 'F8'); });
check('Super is refused on Linux, where the desktop owns it', () => { record(kev('KeyX', { metaKey: true })); assert.match(state(), /Super/); assert.equal(keys.trimCopyShortcut(), 'F8'); });
check('a chord another plugin holds is refused', () => { hk.registerHotkey('smart-dictation', 'Ctrl+Alt+KeyM', () => {}); record(kev('KeyM', { ctrlKey: true, altKey: true })); assert.match(state(), /Already used by smart-dictation/); assert.equal(keys.trimCopyShortcut(), 'F8'); });
check('a free Ctrl+Alt chord is saved', () => { record(kev('KeyT', { ctrlKey: true, altKey: true })); assert.equal(keys.trimCopyShortcut(), 'Ctrl+Alt+KeyT'); assert.equal(shown(), 'Ctrl + Alt + T'); });
check('clearing leaves it unbound, not default', () => { section().querySelector('.plg-shortcut-clear')._fire('click'); assert.equal(keys.trimCopyShortcut(), ''); assert.equal(localStorage.getItem('clideck.trimCopyShortcut'), ''); });
closeSettings();
check('the binding is part of a browser backup and restores with Behavior', () => {
  keys.setTrimCopyShortcut('Ctrl+Alt+KeyT');
  assert.equal(collectBrowserPrefs()['clideck.trimCopyShortcut'], 'Ctrl+Alt+KeyT');
  applyBrowserPrefs({}, ['behavior']);
  assert.equal(keys.trimCopyShortcut(), keys.TRIM_COPY_DEFAULT);
});
console.log(`${checks}/${checks} passed`);
