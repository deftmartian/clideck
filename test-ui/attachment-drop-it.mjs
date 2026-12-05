// IT — dropping files (fork). A file dropped where nothing accepts it must not navigate the browser to it. A drop
// on the terminal stages its files in the draft tray; a drop with a folder, or on the tab strip, is left to
// upstream's drop.js (folder path paste, document tabs); a side shell takes no drop. The drops go through
// upstream's own handler afterwards, which must see an empty drop so it only lowers its veil.
import assert from 'node:assert/strict';
import { installFakeDom, installFakeWs } from './fakedom.mjs';

const dom = installFakeDom();
installFakeWs();
globalThis.fetch = async () => ({ ok: true, text: async () => '', json: async () => ({}) });
globalThis.XMLHttpRequest = class { open() { this.upload = {}; } setRequestHeader() {} send() {} };   // an upload that never finishes
const main = document.createElement('div'); main.className = 'main'; document.body.appendChild(main);
const shellPane = document.createElement('div'); shellPane.className = 'side-term'; main.appendChild(shellPane);

const { store } = await import('../public/js/store.js');
const { getDraft } = await import('../public/js/ui/terminal-draft.js');
const { initAttachmentDrop } = await import('../public/js/ui/attachments.js');
const { initDrop } = await import('../public/js/ui/drop.js');
initDrop();
initAttachmentDrop();

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const session = (id, live = true) => store.applyEvent({ type: 'session.created', sessionId: id, provider: 'shell', name: id, pid: live ? 1 : null, cwd: '/x', live });
const file = (name) => ({ name, type: 'text/plain', size: 10 });
const entryOf = (f, isDirectory) => ({ kind: 'file', getAsFile: () => f, webkitGetAsEntry: () => ({ isDirectory, name: f.name }) });
const drop = (files, { folder = false, target = main } = {}) => ({
  target, clientX: 10, clientY: 10, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
  dataTransfer: { types: ['Files'], files, items: files.map((f) => entryOf(f, folder)), getData: () => '', dropEffect: '' },
});

// ── nowhere to drop: the browser must not open the file ──
session('A');
const over = { dataTransfer: { types: ['Files'], dropEffect: 'copy' }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
dom.winFire('dragover', over);
ok(over.defaultPrevented && over.dataTransfer.dropEffect === 'none', 'a file dragged over a place nothing accepts it shows no drop effect');
const accepted = { dataTransfer: { types: ['Files'], dropEffect: 'copy' }, defaultPrevented: true, preventDefault() {} };
dom.winFire('dragover', accepted);
ok(accepted.dataTransfer.dropEffect === 'copy', 'and one an element already accepted keeps its effect');
const text = { dataTransfer: { types: ['text/plain'] }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
dom.winFire('dragover', text); dom.winFire('drop', text);
ok(!text.defaultPrevented, 'a drag that carries no files is left alone');
const stray = { dataTransfer: { types: ['Files'] }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
dom.winFire('drop', stray);
ok(stray.defaultPrevented, 'a file dropped on nothing is cancelled, not navigated to');

// ── a drop on the terminal goes to the draft tray ──
store.select('A');
// the veil states what the tray does, for any file type
{
  const zip = drop([file('b.zip')]); zip.dataTransfer.items = [{ kind: 'file', type: 'application/zip' }];
  main._fire('dragenter', zip); main._fire('dragover', zip);
  const z = document.querySelector('.drop-zone');
  ok(!z.classList.contains('reject'), 'an archive dragged over the terminal does not show the reject state');
  ok(z.querySelector('.drop-title').textContent.startsWith('Drop to attach to') && /draft/.test(z.querySelector('.drop-sub').textContent), 'the veil says the files join the draft');
  const side = drop([file('c.txt')], { target: shellPane }); main._fire('dragover', side);
  ok(/side shell/i.test(z.querySelector('.drop-sub').textContent), 'over a side shell the veil says it takes nothing');
}
const plain = drop([file('a.txt'), file('b.txt')]);
main._fire('dragenter', drop([file('a.txt')]));
const veil = document.querySelector('.drop-zone');
ok(veil.classList.contains('show'), 'precondition: the veil is up while dragging');
main._fire('drop', plain);
ok(!veil.classList.contains('show'), 'the veil comes down after a drop upstream\'s handler did not upload');
ok(getDraft('A').attachments.length === 2, 'the dropped files are staged in the session\'s draft');
ok(plain.dataTransfer.files.length === 0 && plain.dataTransfer.items.length === 0, 'upstream\'s handler then sees an empty drop and uploads nothing itself');

// ── left to upstream ──
const withFolder = drop([file('dir')], { folder: true });
main._fire('drop', withFolder);
ok(getDraft('A').attachments.length === 2 && withFolder.dataTransfer.files.length === 1, 'a drop carrying a folder is untouched for upstream\'s path paste');
// a folder and a file in one drop: the file goes to the tray, and upstream sees the folder with its own path
{
  const before = getDraft('A').attachments.length;
  const mixed = drop([file('notes.txt'), file('proj')]);
  mixed.dataTransfer.items = [entryOf(mixed.dataTransfer.files[0], false), entryOf(mixed.dataTransfer.files[1], true)];
  const uris = 'file:///home/a/notes.txt\nfile:///home/a/proj';
  mixed.dataTransfer.types = ['Files', 'text/uri-list']; mixed.dataTransfer.getData = (t) => (t === 'text/uri-list' ? uris : '');
  const original = mixed.dataTransfer;
  main._fire('drop', mixed);
  ok(getDraft('A').attachments.length === before + 1, 'the file of a mixed drop goes to the tray');
  const seen = mixed.dataTransfer;
  ok(seen !== original && seen.items.length === 1 && seen.items[0].webkitGetAsEntry().name === 'proj', 'upstream is handed only the folder');
  ok(seen.getData('text/uri-list') === 'file:///home/a/proj', 'and a uri list with only its path, so the folder pastes its own path');
}
const inShell = drop([file('s.txt')], { target: shellPane });
main._fire('drop', inShell);
ok(getDraft('A').attachments.length === 3 && inShell.dataTransfer.files.length === 0, 'a drop on a side shell attaches nothing');
session('D', false);
store.select('D');
const dormant = drop([file('d.txt')]);
main._fire('drop', dormant);
ok(getDraft('D').attachments.length === 0 && dormant.dataTransfer.files.length === 1, 'with no live session the drop is left alone (and cancelled by the window guard)');

console.log(`\n${pass}/${pass} attachment drop checks passed`);
process.exit();
