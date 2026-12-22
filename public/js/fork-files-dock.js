// Fork: the Files dock, a collapsible file explorer docked on the right of the window for the focused session.
// It replaces the per-session Files pane and its header button. The tree is the session's working folder; folders
// expand in place and load lazily through the engine's `list` request (src/files.js). The click model is the
// one in fork-doc-tabs.js (a click previews in the one reusable tab, double-click / Enter pins); this module owns
// session state, refresh, actions and sidebar chrome, delegating icons/forms/virtual-tree to public/js/files-dock/*.
import { store } from './store.js';
import { uploadFile } from './ws.js';
import { showTerminalTab } from './ui/content-dock.js';
import { openFolderPicker } from './ui/folder-picker.js';
import { beginDraftAttachment, finishDraftAttachment, openTerminalDraft } from './ui/terminal-draft.js';
import { toast } from './ui/toast.js';
import { stageFiles } from './ui/attachments.js';
import { registerHotkey } from './ui/hotkeys.js';
import { FIXED_CHORDS, chordLabel, withChord } from './fork-keys.js';
import { closeDocumentsUnder, dirtyDocumentUnder, onQuietFailure, openFile } from './fork-doc-tabs.js';
import { el } from './ui/files.js';
import { storageGet, storageSet } from './fork-util.js';
import { ICONS, icon, formatSize, join, parentOf, baseName, signature, ensureTitle } from './files-dock/icons.js';
import { openNameForm, openConfirmForm, openRowContextMenu } from './files-dock/forms.js';
import { flattenTree, renderVirtualTree, handleTreeKey } from './files-dock/tree.js';
import { createSearch, newSearchState, isSearching } from './files-dock/search.js';
import { syncGit, contextFor, firstVisibleRow, knowsAnyRepo, createGitStrip, paintGitStrip, resetGitAvailability } from './files-dock/git.js';

const PREVIEW_MAX = 5 * 1024 * 1024;
export const DOCK_DEFAULT = 280, DOCK_MIN = 200, DOCK_MAX = 560;
export const NARROW_WINDOW = 1100;
export const PREF_OPEN = 'clideck.filesDock.open', PREF_WIDTH = 'clideck.filesDock.width', PREF_HIDDEN = 'clideck.filesDock.hidden';
const POLL_MIN = 3000, POLL_MAX = 15000, POLL_DIRS = 12, FORCE_DIRS = 40;

async function request(sessionId, action, fields) {
  if (!store.connected) throw new Error('Reconnect before using Files.');
  const response = await fetch('/api/files', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, action, ...fields }),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || result.error || 'File operation failed.');
  return result;
}

// ── state ──────────────────────────────────────────────────────────────────────────────────────────
const states = new Map();
let dock = null;
let current = null;
let prefHidden = storageGet(PREF_HIDDEN) === '1';
let collapsed = false, width = DOCK_DEFAULT, drawerOpen = false, lastFocus = null, openedNarrow = false;

const isMobile = () => !!document.body && document.body.classList.contains('mobile-ui');
const rowHeight = () => (isMobile() ? 44 : 26);
const maxWidth = () => Math.max(DOCK_MIN, Math.min(DOCK_MAX, Math.floor((window.innerWidth || 1200) * 0.5)));
export const clampWidth = (px) => Math.max(DOCK_MIN, Math.min(maxWidth(), Math.round(Number(px) || DOCK_DEFAULT)));
const isNarrow = () => (window.innerWidth || 1200) < NARROW_WINDOW;
const isCollapsed = () => collapsed || (isNarrow() && !openedNarrow);
export const dockShowing = () => !!dock && (isMobile() ? drawerOpen : !isCollapsed());

function stateFor(session) {
  let state = states.get(session.id);
  if (!state) {
    state = { sid: session.id, cwd: session.cwd, root: session.cwd, dirs: new Map(), expanded: new Set(), selected: null, scroll: 0, status: '', busy: false, rows: new Map(), refreshing: false, search: newSearchState(),
      git: new Map(), gitSelf: undefined };   // git context (files-dock/git.js), never part of a folder's listing
    states.set(session.id, state);
  }
  return state;
}
const rootBase = (state) => state.dirs.get(state.root)?.base || state.root;
const atFsRoot = (state) => parentOf(rootBase(state)) === rootBase(state);
const atSessionFolder = (state) => state.root === state.cwd;

async function reroot(state, target, { from } = {}) {
  if (state.navigating || state.busy) return;
  state.navigating = true;
  try {
    let result;
    try { result = await request(state.sid, 'list', { path: target, showHidden: prefHidden }); }
    catch (error) { setStatus(state, `${baseName(target)}: ${error.message}`); return; }
    if (states.get(state.sid) !== state) return;
    const oldRoot = state.dirs.get(state.root);
    let dir = state.dirs.get(target);
    if (!dir) { dir = { entries: null, base: target, sig: '', loading: false, error: '', truncated: false, seq: 0 }; state.dirs.set(target, dir); }
    dir.seq++;
    Object.assign(dir, { entries: result.entries, base: result.path, sig: signature(result.entries) + (result.truncated ? '!' : ''), loading: false, error: '', truncated: !!result.truncated });
    if (from) {
      state.expanded.add(from);
      if (oldRoot && !state.dirs.has(from)) state.dirs.set(from, oldRoot);
    }
    state.root = target; state.selected = from || null; state.status = ''; state.cursor = 0;
    state.gitSelf = undefined;   // it named the old root's repository; the refresh below asks again
    if (state.git) {
      const rootPrefix = result.path === '/' ? '/' : result.path + '/';
      for (const key of [...state.git.keys()]) if (key !== result.path && !key.startsWith(rootPrefix)) state.git.delete(key);
    }
    const hadFocus = !!dock && dock.tree.contains(document.activeElement);
    settle(state);
    if (current === state) dock.search.rootChanged(state);
    const row = from && state.rows.get(from);
    if (current === state && dock) {
      if (row && hadFocus) select(state, from, { focus: true }); else if (row) reveal(state, row); else dock.tree.scrollTop = 0;
      renderTree(); paintToolbar();
      const at = document.activeElement;
      if (at && dock.root.contains(at) && (at.disabled || at.hidden)) focusTree();
    } else state.scroll = row ? row.i * rowHeight() : 0;
    void refreshState(state, { force: true });
  } finally { state.navigating = false; }
}
const goUp = (state) => (state && !atFsRoot(state) ? reroot(state, parentOf(rootBase(state)), { from: rootBase(state) }) : undefined);
const goSessionFolder = (state) => (state && !atSessionFolder(state) ? reroot(state, state.cwd) : undefined);

function targetDir(state) {
  const row = state.selected && state.rows.get(state.selected);
  if (!row) return rootBase(state);
  return row.entry.kind === 'directory' ? row.path : parentOf(row.path);
}

export async function attachPickedFiles(session, files) {
  await stageFiles(session, files);
  const state = states.get(session.id);
  if (state && dockShowing()) void refreshState(state, { force: true });
}

// ── loading & refresh ──────────────────────────────────────────────────────────────────────────────
function loadDir(state, key, { quiet = false } = {}) {
  let dir = state.dirs.get(key);
  if (!dir) { dir = { entries: null, base: key, sig: '', loading: false, error: '', truncated: false, seq: 0 }; state.dirs.set(key, dir); }
  if (quiet && dir.inflight) return dir.inflight;
  const promise = fetchDir(state, key, dir, quiet).finally(() => { if (dir.inflight === promise) dir.inflight = null; });
  dir.inflight = promise;
  return promise;
}
async function fetchDir(state, key, dir, quiet) {
  const seq = ++dir.seq;
  if (!dir.entries) { dir.loading = true; settle(state); }
  try {
    const result = await request(state.sid, 'list', { path: key, showHidden: prefHidden });
    if (states.get(state.sid) !== state || seq !== dir.seq) return false;
    const sig = signature(result.entries) + (result.truncated ? '!' : '');
    const changed = sig !== dir.sig || dir.loading || !!dir.error;
    Object.assign(dir, { entries: result.entries, base: result.path, sig, loading: false, error: '', truncated: !!result.truncated });
    if (changed) settle(state);
    return changed;
  } catch (error) {
    if (states.get(state.sid) !== state || seq !== dir.seq) return false;
    dir.loading = false;
    if (key !== state.root && (!quiet || /ENOENT|ENOTDIR/.test(error.message))) {
      state.expanded.delete(key); state.dirs.delete(key);
      state.status = `${baseName(key)}: ${error.message}`; settle(state);
      return true;
    }
    if (!quiet || !dir.entries) { dir.error = error.message; settle(state); }
    return false;
  }
}

function refreshState(state, { force = false } = {}) {
  if (state.refreshing) {
    if (!force) return Promise.resolve(false);
    return state.refreshing.catch(() => {}).then(() => refreshState(state, { force: true }));
  }
  const task = (async () => {
    const cap = force ? FORCE_DIRS : POLL_DIRS;
    const openDirs = (state.list || []).filter((row) => row.open).map((row) => row.path);
    let keys = [state.root, ...openDirs];
    if (keys.length > cap) {
      const start = (state.cursor || 0) % openDirs.length;
      keys = [state.root, ...openDirs.slice(start, start + cap - 1), ...openDirs.slice(0, Math.max(0, start + cap - 1 - openDirs.length))];
      state.cursor = start + cap - 1;
    }
    let changed = false;
    const loadList = async (list) => {
      for (const key of list) { if (states.get(state.sid) !== state) return; if (await loadDir(state, key, { quiet: !force })) changed = true; }
    };
    await loadList(keys);
    if (force) await loadList((state.list || []).filter((row) => row.open && !state.dirs.get(row.path)?.entries).map((row) => row.path).slice(0, FORCE_DIRS));
    return changed;
  })();
  state.refreshing = task;
  const done = () => { if (state.refreshing === task) state.refreshing = null; refreshGit(state); };
  task.then(done, done);
  return task;
}
export function refreshDock() { return current ? refreshState(current, { force: true }) : Promise.resolve(false); }

// ── git context (files-dock/git.js) ────────────────────────────────────────────────────────────────
// Asked after every refresh, expansion and first listing; a repaint follows only when an answer changed something.
function refreshGit(state) {
  if (states.get(state.sid) !== state || !state.dirs.get(state.root)?.entries) return;
  const firstIndex = () => {
    const first = current === state && dock ? firstVisibleRow(state, dock.tree.scrollTop, rowHeight()) : null;
    return first ? first.i : 0;
  };
  void syncGit(state, {
    rootBase, firstIndex,
    isLive: (s) => states.get(s.sid) === s,
    changed: (s) => { if (current === s && dock) renderTree(); },
  });
}
function paintStrip() {
  if (!dock?.gitStrip) return;
  const state = current;
  const shown = !!state && !dock.tree.hidden && knowsAnyRepo(state);
  const info = shown ? contextFor(state, firstVisibleRow(state, dock.tree.scrollTop, rowHeight())) : null;
  paintGitStrip(dock.gitStrip, { shown, info, canReveal: !!info && state.rows.has(info.root) });
}
function revealRepo(info) {
  const state = current;
  if (state && state.rows.has(info.root)) select(state, info.root, { focus: true });
}

// ── tree coordination ──────────────────────────────────────────────────────────────────────────────
function settle(state) {
  const { items, list } = flattenTree(state);
  state.items = items; state.list = list;
  state.rows = new Map(list.map((row) => [row.path, row]));
  if (state.selected && !state.rows.has(state.selected)) {
    let up = parentOf(state.selected);
    while (up !== state.selected && !state.rows.has(up) && up !== rootBase(state)) { const next = parentOf(up); if (next === up) break; up = next; }
    state.selected = state.rows.has(up) ? up : null;
  }
  if (current === state) paint();
}
function renderTree() { if (dock && current) { renderVirtualTree(dock, current, rowHeight()); paintStrip(); } }
function paint() {
  if (!dock || !current) return;
  const state = current;
  dock.title.textContent = baseName(rootBase(state)); dock.title.title = rootBase(state);
  dock.buttons.session.title = `Back to the session folder: ${state.cwd}`;
  dock.status.textContent = state.status;
  paintToolbar();
  renderTree();
}
function reveal(state, row) {
  const tree = dock.tree, height = rowHeight(), top = row.i * height, view = tree.clientHeight || 600;
  if (top < tree.scrollTop) tree.scrollTop = top;
  else if (top + height > tree.scrollTop + view) tree.scrollTop = top + height - view;
  renderTree();
}
function select(state, path, { focus = false } = {}) {
  state.selected = path;
  if (current === state && dock) {
    const row = state.rows.get(path);
    if (focus && row) reveal(state, row); else renderTree();
    if (focus) { const node = dock.nodes.get(path); ensureTitle(node); node?.focus(); }
    paintToolbar();
  }
}
function rowAt(event) {
  const node = event.target?.closest?.('.fdock-row'), path = node?.getAttribute('data-path');
  return path && current?.rows.has(path) ? path : null;
}
function onTreeClick(event) {
  const state = current, path = state && rowAt(event);
  if (!path) return;
  const entry = state.rows.get(path).entry;
  select(state, path);
  if (entry.kind === 'directory') { if ((event && event.detail) > 1) return; void setExpanded(state, path, !state.expanded.has(path)); }
  else if (entry.kind === 'file' && !entry.symlink && entry.size <= PREVIEW_MAX) open(state, path, { pin: false });
}
function onTreeDblClick(event) {
  const state = current, path = state && rowAt(event);
  if (path && state.rows.get(path).entry.kind !== 'directory') open(state, path);
}
function onTreeContext(event) {
  const state = current;
  if (!state) return;
  event.preventDefault();
  const path = rowAt(event);
  if (path) select(state, path);
  contextMenu(state, event, path);
}
async function setExpanded(state, path, on) {
  if (on) {
    state.expanded.add(path);
    const had = state.dirs.get(path)?.entries;
    if (!had) state.dirs.set(path, { entries: null, base: path, sig: '', loading: true, error: '', truncated: false, seq: 0 });
    settle(state);
    if (!had) await loadDir(state, path);
    refreshGit(state);
  } else {
    state.expanded.delete(path); settle(state);
  }
}

// Show `path` in the tree for a search result: climb to the folder the search ran in when the path is outside the view,
// open every ancestor (loading each one), then select and focus it. `base` is the folder the search ran in.
const under = (path, dir) => path.startsWith(dir.endsWith('/') ? dir : dir + '/');
async function revealPath(state, path, base) {
  if (!under(path, rootBase(state))) await reroot(state, base && under(path, base) ? base : parentOf(path));
  const root = rootBase(state);
  if (states.get(state.sid) !== state || !under(path, root)) { setStatus(state, `${baseName(path)} is outside the folder shown.`); return; }
  let dir = root;
  for (const name of path.slice((root.endsWith('/') ? root : root + '/').length).split('/').slice(0, -1)) {
    dir = join(dir, name);
    state.expanded.add(dir);
    if (!state.dirs.get(dir)?.entries) {
      state.dirs.set(dir, { entries: null, base: dir, sig: '', loading: true, error: '', truncated: false, seq: 0 });
      settle(state);
      await loadDir(state, dir);
      if (states.get(state.sid) !== state) return;
    }
  }
  settle(state);
  if (!state.rows.has(path)) { setStatus(state, `${baseName(path)} is not listed in its folder (the tree shows the first 5,000 entries, and hidden files only when enabled).`); return; }
  select(state, path, { focus: true });
}
function searchOpen(state, item, pin) {
  if (!state.busy) openFile(state.sid, item.path, { pin, name: item.target || item.name });
}

// ── toolbar & actions ──────────────────────────────────────────────────────────────────────────────
function paintToolbar() {
  if (!dock) return;
  const state = current, row = state?.selected && state.rows.get(state.selected), busy = !!state?.busy;
  for (const [name, node] of Object.entries(dock.buttons)) {
    let disabled = !state || busy;
    if (name === 'up') disabled = disabled || atFsRoot(state);
    if (!disabled && ['download', 'rename', 'move', 'delete', 'insert'].includes(name)) disabled = !row;
    if (!disabled && name === 'download') disabled = row.entry.kind === 'directory';
    node.disabled = disabled;
  }
  dock.buttons.session.hidden = !state || atSessionFolder(state);
  dock.buttons.hidden.setAttribute('aria-pressed', String(prefHidden)); dock.buttons.hidden.classList.toggle('is-on', prefHidden);
  dock.panel.classList.toggle('fdock-busy', busy);
}
function setStatus(state, text) { state.status = text; if (current === state && dock) dock.status.textContent = text; }
async function run(state, task) {
  if (state.busy) { toast.info({ title: 'Files is busy', body: 'Wait for the current operation, then try again.' }); return; }
  state.busy = true; setStatus(state, 'Working…'); paintToolbar();
  try { await task(); if (state.status === 'Working…') setStatus(state, ''); }
  catch (error) { setStatus(state, error.message); }
  finally { state.busy = false; if (current === state) paintToolbar(); }
}
const focusSelectedNode = () => { if (current && dock.nodes.get(current.selected)) dock.nodes.get(current.selected).focus(); };
const nameForm = (label, initial, submit, hint) => openNameForm(dock.slot, focusSelectedNode, { label, initial, submit, hint });
const confirmForm = (message, label, accept, decline) => openConfirmForm(dock.slot, focusSelectedNode, { message, label, accept, decline });

function open(state, path, { pin = true } = {}) {
  const row = state.rows.get(path);
  if (!row || state.busy) return;
  if (row.entry.kind === 'directory') void setExpanded(state, path, !state.expanded.has(path));
  else openFile(state.sid, path, { pin, name: row.entry.target || row.entry.name });
}
function download(state, path) {
  run(state, async () => {
    const info = await request(state.sid, 'stat', { path });
    const link = el('a'); link.rel = 'noopener'; link.download = info.name;
    link.href = `/api/files/download?${new URLSearchParams({ sessionId: state.sid, path })}`;
    document.body.append(link); link.click(); link.remove();
    setStatus(state, `Download started: ${info.name} (${formatSize(info.size)})`);
  });
}
function insertPath(state, path) {
  const ticket = beginDraftAttachment(state.sid);
  if (!finishDraftAttachment(ticket, path)) { setStatus(state, 'The draft is full.'); return; }
  closeDrawer(); showTerminalTab(); openTerminalDraft({ focus: true });
}
function create(state, kind) {
  if (state.busy) return;
  const directory = targetDir(state);
  nameForm(kind === 'directory' ? 'New folder name' : 'New file name', '', (name, form) => run(state, async () => {
    const made = await request(state.sid, 'create', { path: directory, name, kind });
    form.remove();
    if (!state.expanded.has(directory) && directory !== rootBase(state)) { state.expanded.add(directory); settle(state); }
    await refreshState(state, { force: true });
    if (state.rows.has(made.path)) select(state, made.path, { focus: true });
    setStatus(state, 'Created.');
  }));
}
function guardOpenDocuments(state, source, action) {
  const unsaved = dirtyDocumentUnder(state.sid, source);
  if (unsaved) throw new Error(`${unsaved.name} has unsaved changes${unsaved.sessionId && unsaved.sessionId !== state.sid ? ' in another session' : ''}. Save or close its tab before ${action}.`);
}
function forget(state, from, to) {
  const prefix = from + '/';
  for (const key of [...state.expanded]) {
    if (key !== from && !key.startsWith(prefix)) continue;
    state.expanded.delete(key); state.dirs.delete(key);
    if (to) state.expanded.add(to + key.slice(from.length));
  }
  if (state.git) {
    for (const key of [...state.git.keys()]) if (key === from || key.startsWith(prefix)) state.git.delete(key);
  }
}
function rename(state, path) {
  const row = state.rows.get(path);
  if (!row || state.busy) return;
  nameForm('New name', row.entry.name, (name, form) => run(state, async () => {
    guardOpenDocuments(state, path, 'renaming it');
    await request(state.sid, 'move', { path, destination: row.parent, name });
    closeDocumentsUnder(state.sid, path); form.remove(); forget(state, path, join(row.parent, name)); state.selected = join(row.parent, name);
    await refreshState(state, { force: true });
  }));
}
function move(state, path) {
  const row = state.rows.get(path);
  if (!row || state.busy) return;
  openFolderPicker(row.parent, (destination) => run(state, async () => {
    guardOpenDocuments(state, path, 'moving it');
    await request(state.sid, 'move', { path, destination });
    closeDocumentsUnder(state.sid, path); forget(state, path); state.selected = null;
    await refreshState(state, { force: true });
  }));
}
function remove(state, path) {
  const row = state.rows.get(path);
  if (!row || state.busy) return;
  nameForm('Type the exact name to delete', '', (typed, form) => {
    if (typed !== row.entry.name) { setStatus(state, 'That is not the exact name. Nothing was deleted.'); return; }
    form.remove(); void deleteEntry(state, row, false);
  }, `Delete ${row.entry.name}? This cannot be undone.`);
}
async function deleteEntry(state, row, recursive) {
  let notEmpty = false;
  await run(state, async () => {
    guardOpenDocuments(state, row.path, 'deleting it');
    try { await request(state.sid, 'delete', { path: row.path, confirmName: row.entry.name, ...(recursive && { recursive: true }) }); }
    catch (error) {
      if (recursive || row.entry.kind !== 'directory' || !/ENOTEMPTY|not empty/i.test(error.message)) throw error;
      notEmpty = true; return;
    }
    closeDocumentsUnder(state.sid, row.path); forget(state, row.path);
    await refreshState(state, { force: true });
  });
  if (notEmpty && states.get(state.sid) === state) {
    confirmForm(`${row.entry.name} is not empty. Delete it and everything inside it? This cannot be undone.`, 'Delete everything',
      () => void deleteEntry(state, row, true), () => setStatus(state, 'Deletion cancelled.'));
  }
}
async function uploadFiles(state, files, destination) {
  if (!files.length) return;
  await run(state, async () => {
    for (const file of files) {
      if (states.get(state.sid) !== state) break;
      setStatus(state, `Uploading ${file.name}…`);
      await uploadFile(state.sid, file.name, file, (progress) => setStatus(state, `Uploading ${file.name}: ${Math.round(progress * 100)}%`), destination);
    }
    await refreshState(state, { force: true });
    setStatus(state, `Uploaded ${files.length === 1 ? files[0].name : files.length + ' files'}.`);
  });
}
function contextMenu(state, event, path) {
  openRowContextMenu(dock, state, event, path, {
    open, create, download, insertPath, rename, move, remove,
    searchIn: (s, path) => dock.search.searchIn(s, path),
    refresh: (s) => void refreshState(s, { force: true }),
  });
}

// ── focused session & live refresh ─────────────────────────────────────────────────────────────────
function show(session) {
  if (!dock) return;
  if (current && dock.tree) current.scroll = dock.tree.scrollTop || 0;
  dock.slot.replaceChildren();
  if (!session) {
    current = null; dock.search.show(null); dock.panel.classList.add('is-empty'); for (const node of dock.nodes.values()) node.remove(); dock.nodes.clear(); dock.status.textContent = '';
    dock.title.textContent = 'Files'; dock.title.title = ''; paintToolbar(); paintStrip(); return;
  }
  dock.panel.classList.remove('is-empty');
  const state = stateFor(session);
  current = state;
  const first = !state.dirs.has(state.root);
  if (!state.list) { state.rows = new Map(); state.list = []; state.items = flattenTree(state).items; }
  paint();
  dock.search.show(state);
  if (dock.tree.scrollTop !== undefined) { dock.tree.scrollTop = state.scroll; renderTree(); }
  if (dockShowing()) { if (first) void loadDir(state, state.root).then(() => refreshGit(state)); else void refreshState(state); }
  schedule();
}

let timer = null, quiet = 0;
const visible = () => !document.hidden;
function schedule() {
  clearTimeout(timer); timer = null;
  if (!current || !dockShowing()) return;
  timer = setTimeout(tick, Math.min(POLL_MAX, POLL_MIN * 2 ** Math.min(quiet, 3)));
  timer.unref?.();
}
async function tick() {
  timer = null;
  const state = current;
  if (state && dockShowing() && visible() && !state.busy && !isSearching(state)) quiet = (await refreshState(state)) ? 0 : quiet + 1;
  schedule();
}
function poke() {
  quiet = 0;
  if (!current || !dockShowing() || !visible()) return;
  clearTimeout(timer);
  timer = setTimeout(tick, 250); timer.unref?.();
}

// ── chrome: collapse, width, drawer ────────────────────────────────────────────────────────────────
const BEHIND = '#rp, .sidebar, .fork-mobile-nav';
let trapped = null;
function trapDrawer(on) {
  if (on === !!trapped) return;
  if (on) {
    dock.root.setAttribute('role', 'dialog'); dock.root.setAttribute('aria-modal', 'true');
    trapped = new Map();
    for (const node of document.querySelectorAll(BEHIND)) { trapped.set(node, !!node.inert); node.inert = true; }
  } else {
    dock.root.removeAttribute('role'); dock.root.removeAttribute('aria-modal');
    for (const [node, was] of trapped) node.inert = was;
    trapped = null;
  }
}
function restoreFocus() {
  for (const target of [lastFocus, document.querySelector('.mobile-more'), dock.headerButton]) {
    if (target && target.isConnected) { target.focus(); if (document.activeElement === target) return; }
  }
}
function applyChrome() {
  if (!dock) return;
  const mobile = isMobile();
  if (!isNarrow()) openedNarrow = false;
  const shut = isCollapsed();
  dock.root.classList.toggle('is-collapsed', !mobile && shut);
  dock.root.classList.toggle('is-drawer-open', mobile && drawerOpen);
  document.body.classList.toggle('files-drawer-open', mobile && drawerOpen);
  dock.root.style.setProperty('--files-dock-w', clampWidth(width) + 'px');
  // Below 240 px a repository marker folds to its glyph, so folder names keep the room (down to the 200 px minimum).
  const shownWidth = mobile ? Math.min(360, (window.innerWidth || 360) * 0.92) : clampWidth(width);
  dock.root.classList.toggle('fdock-narrow-git', shownWidth < 240);
  const showing = dockShowing();
  dock.expandStrip.setAttribute('aria-expanded', String(showing)); dock.toggle.setAttribute('aria-expanded', String(showing));
  dock.panel.hidden = !mobile && shut;
  dock.expandStrip.hidden = mobile || !shut;
  dock.handle.hidden = mobile || shut;
  dock.handle.setAttribute('aria-valuenow', String(clampWidth(width)));
  dock.handle.setAttribute('aria-valuemin', String(DOCK_MIN)); dock.handle.setAttribute('aria-valuemax', String(maxWidth()));
  dock.backdrop.hidden = !(mobile && drawerOpen);
  const clear = mobile ? 8 : (shut ? 34 : clampWidth(width)) + 8;
  document.documentElement.style.setProperty('--files-dock-clear', clear + 'px');
  const side = document.querySelector('.sidebar');
  const room = (window.innerWidth || 1200) - clear - (side && side.getBoundingClientRect ? side.getBoundingClientRect().right : 0);
  // Hide the floating Layout select only when an open dock crowds it; with the dock collapsed a phone forced into
  // desktop mode still keeps its return control.
  document.documentElement.classList.toggle('layout-select-crowded', !mobile && !shut && room < 140);
  trapDrawer(mobile && drawerOpen);
}
export function disposeFilesDock() {
  dock?.observer?.disconnect(); if (dock) dock.observer = null;
  clearTimeout(timer); timer = null;
}
export function setCollapsed(next) {
  collapsed = !!next; storageSet(PREF_OPEN, collapsed ? '0' : '1');
  openedNarrow = !collapsed && isNarrow();
  applyChrome(); onVisibility();
}
function setWidth(px, { persist = true } = {}) { width = clampWidth(px); if (persist) storageSet(PREF_WIDTH, width); applyChrome(); }
function onVisibility() {
  if (dockShowing()) { if (current) { void refreshState(current); schedule(); dock.search.show(current); } else show(store.active()); }
  else { clearTimeout(timer); timer = null; dock?.search.pause(); }
}
export function closeDrawer() {
  if (!drawerOpen) return;
  const inside = dock.root.contains(document.activeElement);
  drawerOpen = false; applyChrome(); onVisibility();
  if (inside || document.activeElement === document.body) restoreFocus();
}
export function toggleFilesDock({ focus = false } = {}) {
  if (!dock) return;
  const showing = dockShowing();
  if (isMobile()) {
    if (showing) { closeDrawer(); return; }
    lastFocus = document.activeElement && !dock.root.contains(document.activeElement) ? document.activeElement : null;
    drawerOpen = true; document.body.classList.remove('fork-sidebar-open'); applyChrome(); onVisibility();
    if (focus) focusTree();
    return;
  }
  setCollapsed(showing);
  if (showing) {
    if (dock.root.contains(document.activeElement)) { const back = lastFocus && lastFocus.isConnected ? lastFocus : null; if (back) back.focus(); else document.activeElement?.blur?.(); }
    return;
  }
  lastFocus = document.activeElement && !dock.root.contains(document.activeElement) ? document.activeElement : null;
  if (focus) focusTree();
}
// Ctrl+Alt+P: open the dock if it is shut and put the cursor in the search field.
export function openFilesSearch() {
  if (!dock) return;
  if (!dockShowing()) toggleFilesDock();
  if (dockShowing() && current) dock.search.focus();
}
export function focusTree() {
  if (!dock || !dockShowing()) return;
  if (current && isSearching(current)) { dock.search.focus({ select: false }); return; }
  const node = (current && dock.nodes.get(current.selected)) || [...dock.nodes.values()].find((n) => n.tabIndex === 0) || dock.tree;
  node.focus(); node.scrollIntoView?.({ block: 'nearest' });
}

function dragHandle(handle) {
  let dragging = false, pointerId = null, startX = 0, startWidth = 0;
  const onMove = (event) => { if (!dragging || event.pointerId !== pointerId) return; setWidth(startWidth + (startX - event.clientX), { persist: false }); event.preventDefault(); };
  const onUp = (event) => {
    if (!dragging || (event && event.pointerId != null && event.pointerId !== pointerId)) return;
    dragging = false; document.body.classList.remove('resizing');
    window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp); window.removeEventListener('blur', onUp);
    try { handle.releasePointerCapture(pointerId); } catch {}
    pointerId = null; storageSet(PREF_WIDTH, clampWidth(width));
  };
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || dragging) return;
    dragging = true; pointerId = event.pointerId; startX = event.clientX; startWidth = clampWidth(width);
    document.body.classList.add('resizing');
    try { handle.setPointerCapture(pointerId); } catch {}
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp); window.addEventListener('blur', onUp);
    event.preventDefault();
  });
  handle.addEventListener('lostpointercapture', onUp);
  handle.addEventListener('dblclick', () => setWidth(DOCK_DEFAULT));
  handle.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 40 : 10;
    if (event.key === 'ArrowLeft') { event.preventDefault(); setWidth(width + step); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); setWidth(width - step); }
    else if (event.key === 'Home') { event.preventDefault(); setWidth(DOCK_MIN); }
    else if (event.key === 'End') { event.preventDefault(); setWidth(maxWidth()); }
  });
}

// ── build & init ───────────────────────────────────────────────────────────────────────────────────
function toolButton(name, label, iconName, action, extra) {
  const node = el('button'); node.type = 'button'; node.className = 'fdock-btn' + (extra ? ' ' + extra : '');
  node.title = label; node.setAttribute('aria-label', label); node.append(icon(iconName));
  node.onclick = action; dock.buttons[name] = node; return node;
}
const selectedPath = () => current?.selected || null;
function toggleHidden() {
  prefHidden = !prefHidden; storageSet(PREF_HIDDEN, prefHidden ? '1' : '0');
  for (const state of states.values()) {
    if (state === current) continue;
    for (const dir of state.dirs.values()) { dir.sig = ''; dir.seq++; }
    // Its search answer was for the other setting: showing the session again asks anew (search.show runs it).
    state.search.data = null;
  }
  if (current) { void refreshState(current, { force: true }); dock.search.refilter(current); }
  paintToolbar();
}

function dropTarget(root) {
  let over = null;
  const mark = (row) => { if (over === row) return; over?.classList.remove('is-drop'); over = row; over?.classList.add('is-drop'); };
  const folderFor = (event) => {
    const rowNode = event.target?.closest?.('.fdock-row'), path = rowNode?.getAttribute('data-path'), row = path && current?.rows.get(path);
    return row ? { node: rowNode, path: row.entry.kind === 'directory' ? row.path : row.parent } : { node: null, path: current ? rootBase(current) : null };
  };
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) root.addEventListener(type, (event) => {
    if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
    event.preventDefault(); event.stopPropagation();
    if (!dockShowing()) { if (type === 'drop') toast.info({ title: 'Files are hidden', body: 'Open Files to upload into the current folder.' }); return; }
    if (!current) return;
    if (type === 'drop') {
      mark(null);
      const dropped = [], items = Array.from(event.dataTransfer.items || []);
      if (items.some((item) => typeof item.webkitGetAsEntry === 'function')) {
        for (const item of items) {
          if (item.kind !== 'file') continue;
          if (item.webkitGetAsEntry?.()?.isDirectory) toast.info({ title: 'Folder not uploaded', body: 'Choose files inside the folder to upload.' });
          else { const file = item.getAsFile(); if (file) dropped.push(file); }
        }
      } else dropped.push(...(event.dataTransfer.files || []));
      void uploadFiles(current, dropped, folderFor(event).path);
    } else if (type === 'dragleave') { if (!root.contains(event.relatedTarget)) mark(null); }
    else { if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; mark(folderFor(event).node && current.rows.get(folderFor(event).node.getAttribute('data-path'))?.entry.kind === 'directory' ? folderFor(event).node : null); }
  });
}

function build(main) {
  const root = el('aside', undefined, 'files-dock'); root.id = 'files-dock'; root.setAttribute('aria-label', 'Files');
  dock = { root, buttons: {}, nodes: new Map() };
  const handle = el('div', undefined, 'fdock-handle'); handle.setAttribute('role', 'separator'); handle.setAttribute('aria-orientation', 'vertical');
  handle.tabIndex = 0; handle.setAttribute('aria-label', 'Resize Files; double-click to reset');
  const strip = el('button', undefined, 'fdock-strip'); strip.type = 'button'; strip.append(icon('expand'), el('span', 'Files', 'fdock-strip-label'));
  strip.title = withChord('Show Files', FIXED_CHORDS.files); strip.setAttribute('aria-label', 'Show Files'); strip.setAttribute('aria-keyshortcuts', 'Control+Alt+E');
  strip.onclick = () => toggleFilesDock({ focus: true });
  const panel = el('div', undefined, 'fdock-panel');
  const head = el('div', undefined, 'fdock-head');
  const title = el('span', 'Files', 'fdock-title');
  const collapse = el('button'); collapse.type = 'button'; collapse.className = 'fdock-btn fdock-collapse';
  collapse.title = withChord('Hide Files', FIXED_CHORDS.files); collapse.setAttribute('aria-label', 'Hide Files'); collapse.append(icon('collapse'));
  collapse.onclick = () => toggleFilesDock();
  const bar = el('div', undefined, 'fdock-bar'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Files actions');
  const bar2 = el('div', undefined, 'fdock-bar fdock-bar-sel'); bar2.setAttribute('role', 'toolbar'); bar2.setAttribute('aria-label', 'Selected item');
  const slot = el('div', undefined, 'fdock-slot');
  dock.search = createSearch({
    current: () => current, showing: () => dockShowing(), connected: () => store.connected, rootOf: rootBase, hidden: () => prefHidden,
    reveal: revealPath, open: searchOpen, focusTree, refresh: (state) => void refreshState(state),
    pickFolder: (start, done) => openFolderPicker(start, done),
    selectedFolder: (state) => { const row = state.selected && state.rows.get(state.selected); return row && row.entry.kind === 'directory' ? row.path : null; },
    treeHidden: (on) => { if (dock.tree.hidden !== on) { dock.tree.hidden = on; if (!on) renderTree(); else paintStrip(); } },
  }, { chord: chordLabel(FIXED_CHORDS.fileSearch) });
  const tree = el('div', undefined, 'fdock-tree'); tree.setAttribute('role', 'tree'); tree.setAttribute('aria-label', 'Files');
  const sizer = el('div', undefined, 'fdock-sizer'); sizer.setAttribute('role', 'none'); tree.append(sizer);
  // The repository and branch of the first row on screen (sticky-scroll style), between the forms slot and the tree.
  const gitStrip = createGitStrip((info) => revealRepo(info));
  dock.gitStrip = gitStrip;
  const status = el('div', '', 'fdock-status'); status.setAttribute('role', 'status');
  const empty = el('div', undefined, 'fdock-empty'); empty.append(el('strong', 'No session selected'), el('span', 'Select a session to browse its files.'));
  const upload = el('input'); upload.type = 'file'; upload.multiple = true; upload.hidden = true; upload.setAttribute('aria-label', 'Upload files');
  Object.assign(dock, { handle, expandStrip: strip, panel, title, slot, tree, sizer, status, upload, toggle: collapse });
  const guard = () => current;
  const upButton = toolButton('up', 'Up one folder', 'up', () => guard() && void goUp(current), 'fdock-nav-btn');
  upButton.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Backspace');
  const homeButton = toolButton('session', 'Session folder', 'home', () => guard() && void goSessionFolder(current), 'fdock-nav-btn');
  head.append(upButton, title, homeButton, collapse);
  bar.append(
    toolButton('newFile', 'New file', 'newFile', () => guard() && create(current, 'file')),
    toolButton('newFolder', 'New folder', 'newFolder', () => guard() && create(current, 'directory')),
    toolButton('upload', 'Upload files', 'upload', () => upload.click()),
    toolButton('refresh', 'Refresh', 'refresh', () => guard() && void refreshState(current, { force: true })),
    toolButton('hidden', 'Show hidden files', 'eye', toggleHidden));
  bar2.append(
    toolButton('download', 'Download', 'download', () => selectedPath() && download(current, selectedPath())),
    toolButton('insert', 'Insert path in terminal', 'path', () => selectedPath() && insertPath(current, selectedPath())),
    toolButton('rename', 'Rename (F2)', 'rename', () => selectedPath() && rename(current, selectedPath())),
    toolButton('move', 'Move', 'move', () => selectedPath() && move(current, selectedPath())),
    toolButton('delete', 'Delete', 'trash', () => selectedPath() && remove(current, selectedPath()), 'fdock-danger-btn'));
  tree.addEventListener('keydown', (event) => handleTreeKey(event, {
    state: current, dock, rowHeight,
    actions: { goUp, select, setExpanded, open, rename, remove, contextMenu, focusSearch: () => dock.search.focus() },
  }));
  tree.addEventListener('click', onTreeClick); tree.addEventListener('dblclick', onTreeDblClick); tree.addEventListener('contextmenu', onTreeContext);
  for (const type of ['pointerover', 'focusin']) tree.addEventListener(type, (event) => ensureTitle(event.target?.closest?.('.fdock-row')));
  if (typeof ResizeObserver === 'function') { dock.observer = new ResizeObserver(() => { if (current) renderTree(); }); dock.observer.observe(tree); }
  let scrollQueued = false;
  tree.addEventListener('scroll', () => { if (scrollQueued) return; scrollQueued = true; requestAnimationFrame(() => { scrollQueued = false; renderTree(); }); });
  upload.onchange = () => { const files = [...upload.files]; upload.value = ''; if (current) void uploadFiles(current, files, targetDir(current)); };
  dropTarget(root);
  panel.append(head, bar, bar2, dock.search.node, slot, gitStrip, tree, dock.search.results, status, empty);
  const backdrop = el('button', undefined, 'fdock-backdrop'); backdrop.type = 'button'; backdrop.setAttribute('aria-label', 'Close Files'); backdrop.onclick = () => closeDrawer();
  dock.backdrop = backdrop;
  root.append(handle, strip, panel, upload);
  main.append(backdrop, root);
  dragHandle(handle);
}

export function initFilesDock() {
  const main = document.querySelector('.main');
  if (!main || dock) return;
  collapsed = storageGet(PREF_OPEN) === '0';
  const stored = parseInt(storageGet(PREF_WIDTH), 10);
  width = Number.isFinite(stored) ? clampWidth(stored) : DOCK_DEFAULT;
  build(main);
  const actions = document.querySelector('.th-actions');
  if (actions) {
    const button = el('button'); button.type = 'button'; button.id = 'th-files-dock'; button.className = 'th-history th-files-dock';
    button.title = withChord('Files', FIXED_CHORDS.files); button.setAttribute('aria-label', 'Files');
    button.setAttribute('aria-keyshortcuts', 'Control+Alt+E'); button.innerHTML = ICONS.folder; button.onclick = () => toggleFilesDock({ focus: true });
    actions.insertBefore(button, document.getElementById('th-history') || null);
    dock.headerButton = button;
  }
  applyChrome();
  registerHotkey('clideck-fork', FIXED_CHORDS.files, (event) => { if (!event?.repeat) toggleFilesDock({ focus: true }); });
  registerHotkey('clideck-fork', FIXED_CHORDS.fileSearch, (event) => { if (!event?.repeat) openFilesSearch(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && isMobile() && drawerOpen && !event.defaultPrevented) closeDrawer(); });
  store.on('active', () => { show(store.active()); applyChrome(); });
  store.on('session:remove', (id) => { states.delete(id); if (current?.sid === id) show(store.active()); });
  // A new connection may be a newer engine: ask for git context again.
  store.on('connection', (on) => { if (on) resetGitAvailability(); });
  let lastStatus = null;
  store.on('session:update', (id) => {
    if (id !== current?.sid) return;
    const session = store.sessions.get(id);
    if (session && session.status !== lastStatus) { const was = lastStatus; lastStatus = session.status; if (was) poke(); }
  });
  onQuietFailure((sid, failedPath, message) => { const state = states.get(sid); if (state) setStatus(state, `${baseName(failedPath)}: ${message}`); });
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('focus', poke);
    window.addEventListener('resize', () => applyChrome());
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poke(); });
  let wasMobile = isMobile();
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => { if (isMobile() === wasMobile) return; wasMobile = isMobile(); applyChrome(); onVisibility(); })
      .observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
  show(store.active());
}
