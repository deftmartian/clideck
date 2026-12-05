// IT — keyboard handling (fork): the hotkey dispatcher, the terminal copy chords, Ctrl+F twice, the remappable
// Trim & Copy chord, and the unload guard. Fake DOM, Linux platform; a second import covers the Mac fold of Meta.
import assert from 'node:assert/strict';
import { installFakeDom } from './fakedom.mjs';
import { waitFor } from './it-harness.mjs';
const dom = installFakeDom();
const written = [];
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Linux x86_64', clipboard: { writeText: async (t) => { written.push(t); } } } });
const hk = await import('../public/js/ui/hotkeys.js');
const keys = await import('../public/js/fork-keys.js');
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS ' + name); };

const mk = (tag, cls, parent = document.body) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; };
const field = mk('textarea', 'composer'); const editor = mk('div', 'cm-content'); editor.isContentEditable = true;
const recorder = mk('button', 'rec'); recorder.setAttribute('data-hotkey-recorder', 'true');
const xtermHost = mk('div', 'xterm'); const xtermArea = mk('textarea', 'helper', xtermHost);
let prevented = 0;
const ev = (extra) => ({ type: 'keydown', key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, target: document.body,
  preventDefault() { prevented++; }, stopPropagation() {}, stopImmediatePropagation() {}, ...extra });
const press = (extra) => dom.docFire('keydown', ev(extra));

// ── registry dispatch ──────────────────────────────────────────────────────────
const fired = { dict: 0, read: 0, typing: 0, save: 0, find: 0, fkey: 0 };
hk.registerHotkey('smart-dictation', 'Ctrl+Alt+KeyM', () => fired.dict++);
hk.registerHotkey('supertonic', 'Ctrl+Alt+KeyR', () => fired.read++);
hk.registerHotkey('typing', 'KeyQ', () => fired.typing++);
hk.registerHotkey('saver', 'Ctrl+KeyS', () => fired.save++);
hk.registerHotkey('finder', 'Ctrl+KeyF', () => fired.find++);
hk.registerHotkey('fkeys', 'F9', () => fired.fkey++);
const chord = { ctrlKey: true, altKey: true, code: 'KeyM', key: 'm' };

check('a registered chord fires from the page', () => { press(chord); assert.equal(fired.dict, 1); });
check('a held key does not fire again, and is still cancelled', () => { prevented = 0; press({ ...chord, repeat: true }); assert.equal(fired.dict, 1); assert.equal(prevented, 1); });
check('composition (isComposing and keyCode 229) is ignored', () => {
  press({ ...chord, isComposing: true }); press({ ...chord, keyCode: 229 });
  assert.equal(fired.dict, 1);
});
check('AltGraph is ignored', () => { press({ ...chord, getModifierState: (n) => n === 'AltGraph' }); assert.equal(fired.dict, 1); });
check('a plain Ctrl+Alt press still reports no AltGraph', () => { press({ ...chord, getModifierState: () => false }); assert.equal(fired.dict, 2); });
check('Meta is not Ctrl on Linux', () => {
  press({ ...chord, ctrlKey: false, metaKey: true });
  press({ ...chord, ctrlKey: false, metaKey: true, altKey: false, code: 'KeyS' });
  assert.equal(fired.dict, 2); assert.equal(fired.save, 0);
});

// ── from text fields ────────────────────────────────────────────────────────────
check('the dictation chord fires from the code editor, the composer and the search bar', () => {
  const before = fired.dict;
  press({ ...chord, target: editor }); press({ ...chord, target: field });
  const bar = mk('div', 'term-search'); const barInput = mk('input', 'term-search-input', bar);
  press({ ...chord, target: barInput });
  assert.equal(fired.dict, before + 3);
});
check('plain typing keys never fire from a field, nor the editor\'s own Ctrl+S / Ctrl+F', () => {
  press({ code: 'KeyQ', key: 'q', target: editor }); press({ code: 'KeyQ', key: 'q', target: field });
  press({ ctrlKey: true, code: 'KeyS', key: 's', target: editor }); press({ ctrlKey: true, code: 'KeyF', key: 'f', target: editor });
  assert.deepEqual([fired.typing, fired.save, fired.find], [0, 0, 0]);
});
check('a function key fires from a field', () => { press({ code: 'F9', key: 'F9', target: field }); assert.equal(fired.fkey, 1); });
check('the shortcut recorder is never a source of hotkeys', () => { const before = fired.dict; press({ ...chord, target: recorder }); assert.equal(fired.dict, before); });
check('the terminals run their own pipeline, so the page-level dispatcher skips them', () => { const before = fired.dict; press({ ...chord, target: xtermArea }); assert.equal(fired.dict, before); });
check('a chord outside any field still behaves as before', () => { press({ ctrlKey: true, code: 'KeyS', key: 's' }); assert.equal(fired.save, 1); });

// ── side shells ─────────────────────────────────────────────────────────────────
check('no plugin hotkey fires from a side shell, including from its own search field', () => {
  const shell = mk('div', 'side-term'); const shellBar = mk('div', 'term-search', shell); const shellInput = mk('input', 'term-search-input', shellBar);
  const before = fired.dict;
  press({ ...chord, target: shellInput });
  assert.equal(fired.dict, before);
});

// ── terminal pipeline ────────────────────────────────────────────────────────────
let handler;
const term = (sel = '') => ({ sel, cleared: 0, inputs: [], cleared_scrollback: 0, parser: { registerOscHandler() {} }, attachCustomKeyEventHandler(fn) { handler = fn; },
  hasSelection() { return !!this.sel; }, getSelection() { return this.sel; }, clearSelection() { this.sel = ''; this.cleared++; },
  input(d) { this.inputs.push(d); }, clear() { this.cleared_scrollback++; } });
const t = term();
hk.attachToTerminal(t, () => 'claude-code');
const tick = () => new Promise((r) => setTimeout(r, 0));
const term_key = (extra) => { let p = false; const accepted = handler(ev({ preventDefault() { p = true; }, ...extra })); return { accepted, prevented: p }; };
{
  t.sel = 'hello';
  const r = term_key({ ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'C', keyCode: 67 });
  await tick();
  check('Ctrl+Shift+C copies, is cancelled, and is withheld from xterm', () => { assert.deepEqual(r, { accepted: false, prevented: true }); assert.equal(written.at(-1), 'hello'); });
  check('Ctrl+Shift+C keeps the selection', () => assert.equal(t.sel, 'hello'));
  t.sel = '';
  check('Ctrl+Shift+C with nothing selected is still cancelled (no DevTools picker)', () => assert.deepEqual(term_key({ ctrlKey: true, shiftKey: true, code: 'KeyC', key: 'C' }), { accepted: false, prevented: true }));
}
{
  t.sel = 'once'; written.length = 0;
  const first = term_key({ ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 });
  await tick();
  check('Ctrl+C with a selection copies and clears it', () => { assert.deepEqual(first, { accepted: false, prevented: true }); assert.equal(written.at(-1), 'once'); assert.equal(t.sel, ''); });
  check('a second Ctrl+C reaches the terminal as ^C', () => assert.deepEqual(term_key({ ctrlKey: true, code: 'KeyC', key: 'c' }), { accepted: true, prevented: false }));
  t.sel = 'ime';
  check('Ctrl+C during composition is left alone', () => { assert.equal(term_key({ ctrlKey: true, code: 'KeyC', isComposing: true }).accepted, true); assert.equal(term_key({ ctrlKey: true, code: 'KeyC', keyCode: 229 }).accepted, true); assert.equal(t.sel, 'ime'); });
  t.sel = '';
}
{
  // Plain HTTP on a LAN address has no navigator.clipboard: the copy must still happen (execCommand), and the
  // selection is cleared only when it did.
  const clipboard = navigator.clipboard; const execCommand = document.execCommand;
  let copied = 0, ok = true;
  navigator.clipboard = undefined; document.execCommand = (cmd) => { if (cmd === 'copy') { copied++; return ok; } return false; };
  t.sel = 'lan';
  term_key({ ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 }); await tick();
  check('Ctrl+C copies through the fallback without navigator.clipboard, then clears', () => { assert.equal(copied, 1); assert.equal(t.sel, ''); });
  ok = false; t.sel = 'kept';
  const failed = term_key({ ctrlKey: true, code: 'KeyC', key: 'c', keyCode: 67 }); await tick();
  check('a copy that fails keeps the selection, so a second Ctrl+C is not an interrupt', () => { assert.equal(failed.accepted, false); assert.equal(t.sel, 'kept'); });
  navigator.clipboard = clipboard; document.execCommand = execCommand; t.sel = '';
}
check('Shift+Enter sends the multiline newline, but not during composition', () => {
  const enter = { key: 'Enter', code: 'Enter', shiftKey: true };
  assert.equal(term_key({ ...enter, isComposing: true }).accepted, true); assert.equal(term_key({ ...enter, keyCode: 229 }).accepted, true);
  assert.equal(t.inputs.length, 0);
  assert.equal(term_key(enter).accepted, false); assert.deepEqual(t.inputs, ['\x1b[13;2u']);
});
check('Ctrl+Shift+K clears by physical key, on any layout', () => {
  assert.equal(term_key({ ctrlKey: true, shiftKey: true, code: 'KeyK', key: 'К' }).accepted, false);
  assert.equal(t.cleared_scrollback, 1);
  assert.equal(term_key({ ctrlKey: true, shiftKey: true, code: 'KeyL', key: 'k' }).accepted, true);   // the letter alone is not the key
  assert.equal(t.cleared_scrollback, 1);
});
check('a registered chord in the terminal fires once and not on repeat or composition', () => {
  const before = fired.dict;
  assert.equal(term_key(chord).accepted, false); assert.equal(fired.dict, before + 1);
  term_key({ ...chord, repeat: true }); term_key({ ...chord, isComposing: true });
  assert.equal(fired.dict, before + 1);
});

// ── Mac folds Cmd into Ctrl; Linux does not ───────────────────────────────────────
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel' } });
const mac = await import('../public/js/ui/hotkeys.js?mac');
let macFired = 0; mac.registerHotkey('p', 'Ctrl+KeyJ', () => macFired++);
check('Cmd fires a Ctrl binding on a Mac', () => { press({ metaKey: true, code: 'KeyJ', key: 'j' }); assert.equal(macFired, 1); });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Linux x86_64' } });

// ── Ctrl+F twice ─────────────────────────────────────────────────────────────────
{
  const { mountTerminalSearch } = await import('../public/js/ui/terminal-search.js');
  const { store } = await import('../public/js/store.js');
  const panel = mk('div', 'panel'); const host = mk('div', 'xterm-host', panel); const area = mk('textarea', 'xta', host);
  const st = { element: host, inputs: [], loadAddon(a) { try { a.activate && a.activate({ onWriteParsed() { return { dispose() {} }; }, onResize() { return { dispose() {} }; }, buffer: { active: { length: 0 } }, options: {}, element: host }); } catch {} }, clearSelection() {}, input(d) { this.inputs.push(d); }, focus() { document.activeElement = area; } };
  store.sessions.set('s', { id: 's', live: true }); store.select?.('s');
  const search = mountTerminalSearch(st, panel);
  const bar = panel._kids.find((n) => n._cls.has('term-search')); const input = bar._walk().find((n) => n._cls.has('term-search-input'));
  const f = (target, extra = {}) => { let p = 0; dom.docFire('keydown', ev({ ctrlKey: true, code: 'KeyF', key: 'f', target, preventDefault() { p++; }, ...extra })); return p; };
  check('Ctrl+F in the terminal opens the search bar', () => { assert.equal(f(area), 1); assert.equal(bar.hidden, false); assert.deepEqual(st.inputs, []); });
  check('the search field carries its shortcut in a tooltip', () => assert.equal(input.title, 'Find in terminal (Ctrl+F)'));
  check('a second Ctrl+F in the bar closes it and sends ^F to the terminal', () => { assert.equal(f(input), 1); assert.equal(bar.hidden, true); assert.deepEqual(st.inputs, ['\x06']); });
  check('Ctrl+F matches the physical key', () => { f(area, { key: 'а' }); assert.equal(bar.hidden, false); f(input, { key: 'а' }); assert.deepEqual(st.inputs, ['\x06', '\x06']); });
  check('a held Ctrl+F does nothing: no flapping, no stray ^F', () => {
    f(area); assert.equal(bar.hidden, false); const sent = st.inputs.length;
    assert.equal(f(area, { repeat: true }), 1); assert.equal(f(input, { repeat: true }), 1);
    assert.equal(bar.hidden, false); assert.equal(st.inputs.length, sent);
    f(input); assert.equal(bar.hidden, true); st.inputs.pop();
  });
  check('Super+F is not the find key on Linux', () => { assert.equal(f(area, { ctrlKey: false, metaKey: true }), 0); assert.equal(bar.hidden, true); });
  check('Ctrl+Alt+F is not the find key', () => { f(area); f(input, { altKey: true }); assert.equal(st.inputs.length, 2); f(input); st.inputs.pop(); });
  search.dispose();
  check('a disposed search no longer answers', () => { f(area); assert.equal(panel._kids.includes(bar), false); });
}

// ── Trim & Copy binding ──────────────────────────────────────────────────────────
check('Trim & Copy defaults to Ctrl+Alt+X, off the bare function keys', () => { assert.equal(keys.trimCopyShortcut(), 'Ctrl+Alt+KeyX'); assert.equal(keys.TRIM_COPY_DEFAULT, 'Ctrl+Alt+KeyX'); });
check('a saved Trim & Copy chord wins, "" clears it, and listeners hear the change', () => {
  const heard = []; const off = keys.onTrimCopyShortcut((c) => heard.push(c));
  assert.equal(keys.setTrimCopyShortcut('F8'), true); assert.equal(keys.trimCopyShortcut(), 'F8');
  keys.setTrimCopyShortcut(''); assert.equal(keys.trimCopyShortcut(), '');
  off(); keys.setTrimCopyShortcut('Ctrl+Alt+KeyT');
  assert.deepEqual(heard, ['F8', '']);
  localStorage.removeItem('clideck.trimCopyShortcut'); assert.equal(keys.trimCopyShortcut(), 'Ctrl+Alt+KeyX');
});
check('a stored chord that could swallow typing falls back to the default', () => {
  for (const bad of ['KeyA', 'Shift+KeyA', 'Meta+KeyX', 'Ctrl+', 'junk key', 'Ctrl+Alt+']) { localStorage.setItem('clideck.trimCopyShortcut', bad); assert.equal(keys.trimCopyShortcut(), keys.TRIM_COPY_DEFAULT, bad); }
  for (const good of ['F8', 'F24', 'Ctrl+KeyJ', 'Alt+Digit1', 'Ctrl+Alt+Backslash']) { localStorage.setItem('clideck.trimCopyShortcut', good); assert.equal(keys.trimCopyShortcut(), good, good); }
  localStorage.removeItem('clideck.trimCopyShortcut');
});
check('labels are generated from the binding', () => {
  assert.equal(keys.chordLabel('Ctrl+Alt+KeyX'), 'Ctrl+Alt+X'); assert.equal(keys.chordLabel(keys.FIXED_CHORDS.sideShell), 'Ctrl+Alt+`');
  assert.equal(keys.withChord('Trim & Copy', 'F8'), 'Trim & Copy (F8)'); assert.equal(keys.withChord('Trim & Copy', ''), 'Trim & Copy');
  assert.equal(keys.chordLabel(keys.FIXED_CHORDS.split), 'Ctrl+Alt+\\');
});

// ── unload guard ─────────────────────────────────────────────────────────────────
{
  const { initUnloadGuard, hasLiveSessions } = await import('../public/js/fork-unload-guard.js');
  const { reloadApp } = await import('../public/js/fork-reload.js');
  const { store } = await import('../public/js/store.js');
  store.sessions.clear();
  initUnloadGuard();
  const unload = () => { const e = { returnValue: undefined, prevented: false, preventDefault() { this.prevented = true; } }; dom.winFire('beforeunload', e); return e; };
  check('no live session: the page closes without a prompt', () => { assert.equal(hasLiveSessions(), false); assert.equal(unload().prevented, false); });
  store.sessions.set('a', { id: 'a', live: false });
  check('a dormant session does not hold the page', () => assert.equal(unload().prevented, false));
  store.sessions.set('b', { id: 'b', live: true });
  check('a live session asks before the page unloads', () => { const e = unload(); assert.equal(e.prevented, true); assert.equal(e.returnValue, ''); });
  check("the app's own reload skips the prompt once, and only once", () => {
    const real = globalThis.location; let reloads = 0;
    globalThis.location = { reload() { reloads++; }, assign() { reloads++; } };
    reloadApp();
    assert.equal(reloads, 1); assert.equal(unload().prevented, false);
    globalThis.location = real;
  });
  // The reload that does not happen (the user cancelled, the navigation failed) must not leave the page unguarded.
  await waitFor(() => unload().prevented === true, { timeout: 5000, interval: 25, label: 'the skip flag to clear after its 2 s window' });
  check('the skip flag clears after 2 s when the reload never happened', () => assert.equal(unload().prevented, true));
}
console.log(`${checks}/${checks} passed`);
