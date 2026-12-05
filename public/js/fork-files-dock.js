// Fork: the Files dock, a collapsible file explorer docked on the right of the window for the focused session.
// It replaces the per-session Files pane and its header button. The tree is the session's working folder; folders
// expand in place and load lazily through the engine's `list` request (src/files.js). The click model is the
// one in fork-doc-tabs.js (a click previews in the one reusable tab, double-click / Enter pins); this module owns
// only the tree, its actions and the sidebar chrome (collapse, width, drawer on a phone, the Ctrl+Alt+E toggle).
//
// State is per session and kept in memory while you switch: expanded folders, selection and scroll. Open or
// collapsed and the width persist per browser (localStorage). There is no engine file watcher, so the open
// tree refreshes by a bounded poll (see "Live refresh") and after every action of its own.
import { store } from './store.js';
import { uploadFile } from './ws.js';
import { showTerminalTab } from './ui/content-dock.js';
import { openFolderPicker } from './ui/folder-picker.js';
import { openMenu } from './ui/menu.js';
import { beginDraftAttachment, finishDraftAttachment, openTerminalDraft } from './ui/terminal-draft.js';
import { toast } from './ui/toast.js';
import { stageFiles } from './ui/attachments.js';
import { registerHotkey } from './ui/hotkeys.js';
import { FIXED_CHORDS, withChord } from './fork-keys.js';
import { closeDocumentsUnder, dirtyDocumentUnder, onQuietFailure, openFile } from './fork-doc-tabs.js';
import { el } from './ui/files.js';

// A single click only previews a regular file the code view will take (its 5 MiB limit); anything else just
// selects, so picking a file to download, rename or delete never loads it. Double-click and Enter open all.
const PREVIEW_MAX = 5 * 1024 * 1024;
export const DOCK_DEFAULT = 280, DOCK_MIN = 200, DOCK_MAX = 560;
export const NARROW_WINDOW = 1100;   // below this the dock is collapsed (the terminal keeps about 60 columns) until the reader opens it
export const PREF_OPEN = 'clideck.filesDock.open', PREF_WIDTH = 'clideck.filesDock.width', PREF_HIDDEN = 'clideck.filesDock.hidden';
// Live refresh: at most POLL_DIRS folders per cycle, every POLL_MIN ms while things change, backing off to
// POLL_MAX ms after consecutive quiet cycles; none while the page is hidden or the dock is not showing.
const POLL_MIN = 3000, POLL_MAX = 15000, POLL_DIRS = 12, FORCE_DIRS = 40;

const svg = (body) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const FILE_PATH = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>';
const FOLDER_PATH = '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>';
const ICONS = {
  folder: svg(FOLDER_PATH), file: svg(FILE_PATH + '<path d="M14 3v5h5"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
  up: svg('<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>'), home: svg('<path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  newFolder: svg(FOLDER_PATH + '<path d="M12 10v6M9 13h6"/>'), newFile: svg(FILE_PATH + '<path d="M12 11v6M9 14h6"/>'),
  upload: svg('<path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M5 20h14"/>'), download: svg('<path d="M12 4v12"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/>'),
  eye: svg('<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  rename: svg('<path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16z"/>'), move: svg('<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>'),
  path: svg('<path d="M5 8l4 4-4 4"/><path d="M12 17h7"/>'),
  // The chevron points the way the panel moves: a right-hand dock hides with › and shows again with ‹.
  collapse: svg('<path d="M9 6l6 6-6 6"/>'), expand: svg('<path d="M15 6l-6 6 6 6"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
};
// Each icon is parsed once; every use is a clone of that template.
const iconTemplates = new Map();
function icon(name, className) {
  let template = iconTemplates.get(name);
  if (!template) { template = el('span'); template.innerHTML = ICONS[name]; template.setAttribute('aria-hidden', 'true'); iconTemplates.set(name, template); }
  const node = template.cloneNode(true); node.className = className || 'fdock-ic'; return node;
}
function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024; const units = ['KB', 'MB', 'GB', 'TB']; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
let dateFormat = null;   // one formatter: building one per row cost more than the rest of a repaint
const formatDate = (ms) => {
  if (!Number.isFinite(ms)) return '';
  dateFormat = dateFormat || new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return dateFormat.format(new Date(ms));
};
const join = (base, name) => String(base).replace(/[\\/]+$/, '') + '/' + name;
const parentOf = (path) => { const cut = String(path).replace(/[\\/]+$/, '').lastIndexOf('/'); return cut <= 0 ? '/' : path.slice(0, cut); };
const baseName = (path) => String(path).replace(/[\\/]+$/, '').split('/').pop() || '/';
const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, String(value)); } catch { /* storage denied: the preference lasts this page load */ } };

async function request(sessionId, action, fields) {
  if (!store.connected) throw new Error('Reconnect before using Files.');
  const response = await fetch('/api/files', { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, action, ...fields }) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || result.error || 'File operation failed.');
  return result;
}

// ── state ──────────────────────────────────────────────────────────────────────────────────────────
// The root starts at the session's working folder (`cwd`) and Up / Session folder move it, kept per session while
// you switch sessions. It is not persisted: a reload starts every session back at its working folder.
const states = new Map();   // session id -> { sid, cwd, root, dirs, expanded, selected, scroll, status, busy, rows }
let dock = null;            // the DOM (built by initFilesDock)
let current = null;         // the state being shown
let prefHidden = read(PREF_HIDDEN) === '1';
let collapsed = false, width = DOCK_DEFAULT, drawerOpen = false, lastFocus = null;
let openedNarrow = false;   // the reader opened the dock in a narrow window; a wider one forgets it

const isMobile = () => !!document.body && document.body.classList.contains('mobile-ui');
const maxWidth = () => Math.max(DOCK_MIN, Math.min(DOCK_MAX, Math.floor((window.innerWidth || 1200) * 0.5)));
export const clampWidth = (px) => Math.max(DOCK_MIN, Math.min(maxWidth(), Math.round(Number(px) || DOCK_DEFAULT)));
// What the user can see right now: the desktop column expanded, or the phone drawer open.
const isNarrow = () => (window.innerWidth || 1200) < NARROW_WINDOW;
// Collapsed by choice, or by the window: a saved-open dock in a narrow window would leave the terminal a few columns.
// The saved choice is not overwritten; widening the window brings the dock back.
const isCollapsed = () => collapsed || (isNarrow() && !openedNarrow);
export const dockShowing = () => !!dock && (isMobile() ? drawerOpen : !isCollapsed());

function stateFor(session) {
  let state = states.get(session.id);
  if (!state) {
    state = { sid: session.id, cwd: session.cwd, root: session.cwd, dirs: new Map(), expanded: new Set(), selected: null, scroll: 0, status: '', busy: false, rows: new Map(), refreshing: false };
    states.set(session.id, state);
  }
  return state;
}
const rootBase = (state) => state.dirs.get(state.root)?.base || state.root;
const atFsRoot = (state) => parentOf(rootBase(state)) === rootBase(state);
const atSessionFolder = (state) => state.root === state.cwd;

// Moves the root to `target` (its parent, or the session folder) once that folder has listed: an unreadable folder
// leaves the root as it was and says why. Expanded folders are absolute paths, so they survive the move. Going up,
// the folder we came from stays open and selected (it is a row now); going back, nothing is selected, so the
// root itself is the target folder. (An old root that is a dot-folder has no row in the parent unless hidden
// files are shown; the selection then falls to nothing.)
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
    const hadFocus = !!dock && dock.tree.contains(document.activeElement);
    settle(state);
    const row = from && state.rows.get(from);
    if (current === state && dock) {
      if (row && hadFocus) select(state, from, { focus: true }); else if (row) reveal(state, row); else dock.tree.scrollTop = 0;
      renderTree(); paintToolbar();
      // A control that just went away (the Session folder button, Up at the top) must not drop focus on the page.
      const at = document.activeElement;
      if (at && dock.root.contains(at) && (at.disabled || at.hidden)) focusTree();
    } else state.scroll = row ? row.i * rowHeight() : 0;
    void refreshState(state, { force: true });
  } finally { state.navigating = false; }
}
function goUp(state) { if (state && !atFsRoot(state)) return reroot(state, parentOf(rootBase(state)), { from: rootBase(state) }); }
function goSessionFolder(state) { if (state && !atSessionFolder(state)) return reroot(state, state.cwd); }

// The folder an action works in: the selected folder, a selected file's folder, otherwise the root.
function targetDir(state) {
  const row = state.selected && state.rows.get(state.selected);
  if (!row) return rootBase(state);
  return row.entry.kind === 'directory' ? row.path : parentOf(row.path);
}
// The header's Attach (and the phone composer's) is the ordinary attachment path, whatever the dock is doing; the
// dock only shows what landed.
export async function attachPickedFiles(session, files) {
  await stageFiles(session, files);
  const state = states.get(session.id);
  if (state && dockShowing()) void refreshState(state, { force: true });
}

// ── loading ────────────────────────────────────────────────────────────────────────────────────────
const signature = (entries) => entries.map((entry) => `${entry.name}\0${entry.kind}\0${entry.size ?? ''}\0${entry.modified ?? ''}\0${entry.target ?? ''}`).join('\n');
// Loads one folder. `quiet` (a refresh) keeps what is on screen on a transient failure; only a folder that is
// gone is dropped. Resolves true when the listing changed.
function loadDir(state, key, { quiet = false } = {}) {
  let dir = state.dirs.get(key);
  if (!dir) { dir = { entries: null, base: key, sig: '', loading: false, error: '', truncated: false, seq: 0 }; state.dirs.set(key, dir); }
  // A poll never doubles a request already in flight; an action's own reload supersedes it.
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
      // A folder that vanished (or never opened) collapses and says why; the parent's next listing drops its row.
      state.expanded.delete(key); state.dirs.delete(key);
      state.status = `${baseName(key)}: ${error.message}`; settle(state);
      return true;
    }
    if (!quiet || !dir.entries) { dir.error = error.message; settle(state); }
    return false;
  }
}
// Re-listing the visible tree: the root and the open folders on screen (bounded), preserving all state. A poll
// that finds one running does nothing; a forced reload (after an action) waits for the running one and then
// runs, because the listings that poll is fetching may predate the action.
function refreshState(state, { force = false } = {}) {
  if (state.refreshing) {
    if (!force) return Promise.resolve(false);
    return state.refreshing.catch(() => {}).then(() => refreshState(state, { force: true }));
  }
  const run = (async () => {
    // The root, then the open folders. Past the cap a poll takes the next slice each cycle, so none starves.
    const cap = force ? FORCE_DIRS : POLL_DIRS, open = (state.list || []).filter((row) => row.open).map((row) => row.path);
    let keys = [state.root, ...open];
    if (keys.length > cap) {
      const start = (state.cursor || 0) % open.length;
      keys = [state.root, ...open.slice(start, start + cap - 1), ...open.slice(0, Math.max(0, start + cap - 1 - open.length))];
      state.cursor = start + cap - 1;
    }
    let changed = false;
    const load = async (list) => { for (const key of list) { if (states.get(state.sid) !== state) return; if (await loadDir(state, key, { quiet: !force })) changed = true; } };
    await load(keys);
    // Folders this pass opened (an action expanded them) have no listing yet.
    if (force) await load((state.list || []).filter((row) => row.open && !state.dirs.get(row.path)?.entries).map((row) => row.path).slice(0, FORCE_DIRS));
    return changed;
  })();
  state.refreshing = run;
  const done = () => { if (state.refreshing === run) state.refreshing = null; };
  run.then(done, done);
  return run;
}
export function refreshDock() { return current ? refreshState(current, { force: true }) : Promise.resolve(false); }

// ── the flat list of visible rows ──────────────────────────────────────────────────────────────────
const MAX_DEPTH = 32;
// `items` is every line of the tree in order (rows and notes); `list` only the rows (keyboard order).
function flatten(state) {
  const items = [], list = [];
  const note = (text, level, error) => items.push({ note: text, level, error: !!error });
  const walk = (key, level, chain, ancestors) => {
    const dir = state.dirs.get(key);
    if (!dir?.entries) return;
    let position = 0;
    for (const entry of dir.entries) {
      const path = join(dir.base, entry.name);
      const child = entry.kind === 'directory' && state.expanded.has(path) ? state.dirs.get(path) : null;
      // A link back into a folder already open above it (loop -> .) would unfold forever: the row stays closed.
      const loop = !!child && (chain.has(child.base) || level >= MAX_DEPTH);
      const open = !!child && !loop;
      const row = { entry, path, level, open, loop, parent: dir.base, up: ancestors, size: dir.entries.length, pos: ++position };
      row.i = items.length; row.n = list.length; items.push(row); list.push(row);
      if (loop) note(level >= MAX_DEPTH ? 'Too deep to open here.' : 'This link leads back into a folder that is already open.', level + 1);
      if (!open) continue;
      if (child.error) note(child.error, level + 1, true);
      else if (child.loading && !child.entries) note('Loading…', level + 1);
      else if (child.entries && !child.entries.length) note('Empty', level + 1);
      chain.add(child.base); walk(path, level + 1, chain, path); chain.delete(child.base);
      if (child.truncated) note('Showing the first 5,000 entries.', level + 1);
    }
  };
  const root = state.dirs.get(state.root);
  if (root?.error) note(root.error, 1, true);
  else if (!root?.entries) note('Loading…', 1);
  else {
    walk(state.root, 1, new Set([root.base]), null);
    if (!list.length) note('This folder is empty.', 1);
    if (root.truncated) note('Showing the first 5,000 entries of this folder.', 1);
  }
  return { items, list };
}
// After the data changed: rebuild the index, keep the selection on something that still exists, repaint.
function settle(state) {
  const { items, list } = flatten(state);
  state.items = items; state.list = list;
  state.rows = new Map(list.map((row) => [row.path, row]));
  if (state.selected && !state.rows.has(state.selected)) {
    // Walk up to the nearest ancestor still shown (a collapsed parent, a deleted file's folder), else nothing.
    let up = parentOf(state.selected);
    while (up !== state.selected && !state.rows.has(up) && up !== rootBase(state)) { const next = parentOf(up); if (next === up) break; up = next; }
    state.selected = state.rows.has(up) ? up : null;
  }
  if (current === state) paint();
}

// ── painting ───────────────────────────────────────────────────────────────────────────────────────
// Only the rows in view (plus a margin) exist as elements: a folder of 30,000 entries costs the same to show as
// one of 30. Rows have a fixed height, sit absolutely in a sizer as tall as the whole list, and are reused by
// path as the listing changes, so a change touches only the rows whose data differ.
const OVERSCAN = 30;
const rowHeight = () => (isMobile() ? 44 : 26);
function rowKind(entry) { return entry.kind === 'directory' ? 'folder' : entry.symlink ? 'link' : 'file'; }
function tooltip(entry) {
  const detail = [entry.kind === 'directory' ? 'Folder' : formatSize(entry.size), formatDate(entry.modified)].filter(Boolean).join(' · ');
  return detail ? `${entry.name}\n${detail}` : entry.name;
}
// Built on hover or focus, not for every row.
function ensureTitle(node) { if (node && node._row && !node.title) node.title = tooltip(node._row.entry); }
function paint() {
  if (!dock || !current) return;
  const state = current;
  dock.title.textContent = baseName(rootBase(state)); dock.title.title = rootBase(state);
  dock.buttons.session.title = `Back to the session folder: ${state.cwd}`;
  dock.status.textContent = state.status;
  paintToolbar();
  renderTree();
}
function makeRow() {
  const node = el('div', undefined, 'fdock-row');
  node.setAttribute('role', 'treeitem'); node.tabIndex = -1;
  node._chev = icon('chevron', 'fdock-chev'); node._icon = icon('file', 'fdock-ic fdock-ic-file'); node._name = el('span', undefined, 'fdock-name');
  node.append(node._chev, node._icon, node._name);
  return node;
}
function updateRow(state, node, row, top, focusable) {
  const entry = row.entry, isDir = entry.kind === 'directory', selected = state.selected === row.path;
  node._row = row;
  const sig = `${row.level}|${row.size}|${row.pos}|${row.open}|${entry.name}|${entry.kind}|${entry.symlink ? 1 : 0}|${entry.size}|${entry.modified}`;
  if (node._sig !== sig) {
    node._sig = sig; node.title = '';   // the tooltip is rebuilt on the next hover
    node.setAttribute('aria-level', String(row.level)); node.setAttribute('aria-label', entry.name);
    node.setAttribute('aria-setsize', String(row.size)); node.setAttribute('aria-posinset', String(row.pos));
    node.setAttribute('data-path', row.path);
    if (isDir) node.setAttribute('aria-expanded', String(row.open)); else node.removeAttribute('aria-expanded');
    node.style.setProperty('--lvl', row.level);
    node._chev.className = 'fdock-chev' + (row.open ? ' is-open' : '') + (isDir ? '' : ' is-blank');
    const kind = rowKind(entry);
    if (node._kind !== kind) { const next = icon(kind, `fdock-ic fdock-ic-${kind}`); node._icon.replaceWith(next); node._icon = next; node._kind = kind; }
    if (node._name.textContent !== entry.name) node._name.textContent = entry.name;
  }
  if (node._selected !== selected) {
    node._selected = selected; node.classList.toggle('is-selected', selected); node.setAttribute('aria-selected', String(selected));
  }
  const tab = row.path === focusable ? 0 : -1;
  if (node.tabIndex !== tab) node.tabIndex = tab;
  if (node._top !== top) { node._top = top; node.style.top = top + 'px'; }
}
function makeNote() { const node = el('div', undefined, 'fdock-note'); node.setAttribute('role', 'none'); return node; }
function updateNote(node, item, top) {
  const sig = `${item.level}|${item.error}|${item.note}`;
  if (node._sig !== sig) {
    node._sig = sig; node.textContent = item.note; node.className = 'fdock-note' + (item.error ? ' fdock-error' : ''); node.style.setProperty('--lvl', item.level);
  }
  if (node._top !== top) { node._top = top; node.style.top = top + 'px'; }
}
function renderTree() {
  if (!dock || !current) return;
  const state = current, tree = dock.tree, items = state.items || (state.items = flatten(state).items);
  const hadFocus = tree.contains(document.activeElement), height = rowHeight();
  dock.sizer.style.height = items.length * height + 'px';
  const view = tree.clientHeight || 600, scrolled = tree.scrollTop || 0;
  const first = Math.max(0, Math.floor(scrolled / height) - OVERSCAN), last = Math.min(items.length, Math.ceil((scrolled + view) / height) + OVERSCAN);
  const focusable = state.selected && state.rows.has(state.selected) ? state.selected : state.list?.[0]?.path;
  const nodes = dock.nodes, wanted = new Set(), order = [];
  for (let i = first; i < last; i++) {
    const item = items[i], isNote = item.note !== undefined, key = isNote ? 'note:' + i : item.path;
    let node = nodes.get(key);
    if (!node) { node = isNote ? makeNote() : makeRow(); nodes.set(key, node); }
    if (isNote) updateNote(node, item, i * height); else updateRow(state, node, item, i * height, focusable);
    wanted.add(key); order.push(node);
  }
  for (const [key, node] of nodes) if (!wanted.has(key)) { node.remove(); nodes.delete(key); }
  const present = dock.sizer.children;
  order.forEach((node, index) => { if (present[index] !== node) dock.sizer.insertBefore(node, present[index] || null); });
  tree.tabIndex = nodes.has(focusable) ? -1 : 0;
  if (hadFocus && !tree.contains(document.activeElement)) (nodes.get(focusable) || tree).focus();
}
// Scroll so item `index` is on screen, then draw it.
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
// One handler each on the tree: a row is found from the event target.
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
  else if (entry.kind === 'file' && !entry.symlink && entry.size <= PREVIEW_MAX) open(state, path, { pin: false });   // a click previews, a double-click pins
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
    if (!had) { state.dirs.set(path, { entries: null, base: path, sig: '', loading: true, error: '', truncated: false, seq: 0 }); }
    settle(state);
    if (!had) await loadDir(state, path);
  } else {
    state.expanded.delete(path); settle(state);
  }
}

// ── toolbar ────────────────────────────────────────────────────────────────────────────────────────
function paintToolbar() {
  if (!dock) return;
  const state = current, row = state?.selected && state.rows.get(state.selected);
  const busy = !!state?.busy;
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

// ── actions ────────────────────────────────────────────────────────────────────────────────────────
function setStatus(state, text) { state.status = text; if (current === state && dock) dock.status.textContent = text; }
async function run(state, task) {
  if (state.busy) { toast.info({ title: 'Files is busy', body: 'Wait for the current operation, then try again.' }); return; }
  state.busy = true; setStatus(state, 'Working…'); paintToolbar();
  try { await task(); if (state.status === 'Working…') setStatus(state, ''); }
  catch (error) { setStatus(state, error.message); }
  finally { state.busy = false; if (current === state) paintToolbar(); }
}
function open(state, path, { pin = true } = {}) {
  const row = state.rows.get(path);
  if (!row || state.busy) return;
  if (row.entry.kind === 'directory') void setExpanded(state, path, !state.expanded.has(path));
  else openFile(state.sid, path, { pin, name: row.entry.target || row.entry.name });
}
function download(state, path) {
  run(state, async () => {
    // Show validation errors in the dock before handing the transfer to the browser.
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
// Inline forms in the slot above the tree, in place of a browser dialog.
function nameForm(label, initial, submit, hint) {
  const form = el('form', undefined, 'fdock-form');
  const field = el('input'); field.setAttribute('aria-label', label); field.autocomplete = 'off'; field.spellcheck = false; field.value = initial; field.placeholder = label;
  const cancel = formButton('Cancel', () => closeForm(form));
  if (hint) form.append(el('span', hint, 'fdock-hint'));
  form.append(field, el('div', undefined, 'fdock-form-row'));
  form.lastElementChild.append(formButton('Confirm', () => form.requestSubmit(), 'fdock-primary'), cancel);
  form.onsubmit = (event) => { event.preventDefault(); if (field.value) submit(field.value, form); };
  form.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); closeForm(form); } });
  dock.slot.replaceChildren(form); field.focus(); field.select();
}
function confirmForm(message, label, accept, decline) {
  const form = el('form', undefined, 'fdock-form');
  const row = el('div', undefined, 'fdock-form-row'), cancel = formButton('Cancel', () => { closeForm(form); if (decline) decline(); });
  row.append(formButton(label, () => form.requestSubmit(), 'fdock-danger'), cancel);
  form.append(el('span', message, 'fdock-hint'), row);
  form.onsubmit = (event) => { event.preventDefault(); form.remove(); accept(); };
  form.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); closeForm(form); if (decline) decline(); } });
  dock.slot.replaceChildren(form); cancel.focus();   // Cancel, not the destructive default
}
function formButton(text, action, className) { const node = el('button', text, className); node.type = 'button'; node.onclick = action; return node; }
function closeForm(form) { form.remove(); if (current && dock.nodes.get(current.selected)) dock.nodes.get(current.selected).focus(); }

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
// A document tab holding unsaved text for this file or folder must be saved or closed first; clean ones close after.
function guardOpenDocuments(state, source, action) {
  const unsaved = dirtyDocumentUnder(state.sid, source);
  if (unsaved) throw new Error(`${unsaved.name} has unsaved changes${unsaved.sessionId && unsaved.sessionId !== state.sid ? ' in another session' : ''}. Save or close its tab before ${action}.`);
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
// `from` (and anything under it) is no longer where it was. Its expanded folders follow a rename to `to`, and
// are dropped for a move or a delete; the next listing loads them where they now are.
function forget(state, from, to) {
  const prefix = from + '/';
  for (const key of [...state.expanded]) {
    if (key !== from && !key.startsWith(prefix)) continue;
    state.expanded.delete(key); state.dirs.delete(key);
    if (to) state.expanded.add(to + key.slice(from.length));
  }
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

// ── context menu ───────────────────────────────────────────────────────────────────────────────────
function contextMenu(state, event, path) {
  const row = path ? state.rows.get(path) : null, isDir = !row || row.entry.kind === 'directory';
  const items = [];
  const later = (fn) => () => setTimeout(fn, 0);   // let the menu return focus first; a form then takes it
  if (row) items.push({ label: isDir ? (row.open ? 'Collapse' : 'Expand') : 'Open', onSelect: later(() => open(state, path)) });
  items.push({ label: isDir ? 'New file here' : 'New file beside it', onSelect: later(() => create(state, 'file')) },
    { label: isDir ? 'New folder here' : 'New folder beside it', onSelect: later(() => create(state, 'directory')) },
    { label: 'Upload here…', onSelect: later(() => dock.upload.click()) });
  if (row) {
    items.push({ separator: true });
    if (!isDir) items.push({ label: 'Download', onSelect: later(() => download(state, path)) });
    items.push({ label: 'Insert path in terminal', onSelect: later(() => insertPath(state, path)) },
      { label: 'Rename…', onSelect: later(() => rename(state, path)) }, { label: 'Move…', onSelect: later(() => move(state, path)) },
      { label: 'Delete…', danger: true, onSelect: later(() => remove(state, path)) });
  }
  items.push({ separator: true }, { label: 'Refresh', onSelect: later(() => void refreshState(state, { force: true })) });
  const point = event.clientX != null ? { x: event.clientX, y: event.clientY } : (dock.nodes.get(path) || dock.tree);
  const returnTo = (path && dock.nodes.get(path)) || dock.tree;
  openMenu(point, items, { returnFocus: returnTo, pointerReturnFocus: returnTo, sourceEvent: event });
}

// ── keyboard ───────────────────────────────────────────────────────────────────────────────────────
function onTreeKey(event) {
  const state = current;
  if (!state || event.ctrlKey || event.metaKey) return;
  if (event.altKey) {
    if (event.key === 'ArrowUp' && !event.shiftKey) { event.preventDefault(); void goUp(state); }
    return;
  }
  const list = state.list || [];
  // Keys act on the selection, or on the focused row when nothing is selected yet.
  const at = state.selected || event.target?.closest?.('.fdock-row')?.getAttribute('data-path');
  const row = (at && state.rows.get(at)) || null, index = row ? row.n : -1;
  const go = (target) => { if (target) { event.preventDefault(); select(state, target.path, { focus: true }); } };
  switch (event.key) {
    case 'ArrowDown': event.preventDefault(); go(list[index + 1] || (index < 0 ? list[0] : null)); break;
    case 'ArrowUp': go(list[index - 1]); break;
    case 'Backspace':
      // Not while a rename / new-item form is open (the slot holds it), and not for a modified press.
      if (event.shiftKey || dock.slot.firstChild) break;
      event.preventDefault(); void goUp(state); break;
    case 'Home': go(list[0]); break;
    case 'End': go(list[list.length - 1]); break;
    case 'PageDown': case 'PageUp': {
      const page = Math.max(1, Math.floor((dock.tree.clientHeight || 600) / rowHeight()) - 1), from = index < 0 ? 0 : index;
      go(list[Math.max(0, Math.min(list.length - 1, from + (event.key === 'PageDown' ? page : -page)))]);
      break;
    }
    case 'ArrowRight':
      if (!row) break;
      event.preventDefault();
      if (row.entry.kind === 'directory') { if (!row.open) void setExpanded(state, row.path, true); else go(list[index + 1]?.level > row.level ? list[index + 1] : null); }
      break;
    case 'ArrowLeft':
      if (!row) break;
      event.preventDefault();
      if (row.open) void setExpanded(state, row.path, false);
      else go(state.rows.get(row.up));
      break;
    case 'Enter': if (row) { event.preventDefault(); open(state, row.path); } break;
    case ' ': if (row) { event.preventDefault(); select(state, row.path); } break;
    case 'F2': if (row) { event.preventDefault(); rename(state, row.path); } break;
    case 'Delete': if (row) { event.preventDefault(); remove(state, row.path); } break;
    case 'ContextMenu': if (row) { event.preventDefault(); contextMenu(state, {}, row.path); } break;
    case 'F10': if (row && event.shiftKey) { event.preventDefault(); contextMenu(state, {}, row.path); } break;
    default:
  }
}

// ── following the focused session ──────────────────────────────────────────────────────────────────
function show(session) {
  if (!dock) return;
  if (current && dock.tree) current.scroll = dock.tree.scrollTop || 0;
  dock.slot.replaceChildren();
  if (!session) {
    current = null; dock.panel.classList.add('is-empty'); for (const node of dock.nodes.values()) node.remove(); dock.nodes.clear(); dock.status.textContent = '';
    dock.title.textContent = 'Files'; dock.title.title = ''; paintToolbar(); return;
  }
  dock.panel.classList.remove('is-empty');
  const state = stateFor(session);
  current = state;
  const first = !state.dirs.has(state.root);
  if (!state.list) { state.rows = new Map(); state.list = []; state.items = flatten(state).items; }
  paint();
  if (dock.tree.scrollTop !== undefined) { dock.tree.scrollTop = state.scroll; renderTree(); }
  // A collapsed dock lists nothing: opening it does (onVisibility).
  if (dockShowing()) { if (first) void loadDir(state, state.root); else void refreshState(state); }
  schedule();
}

// ── live refresh ───────────────────────────────────────────────────────────────────────────────────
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
  if (state && dockShowing() && visible() && !state.busy) quiet = (await refreshState(state)) ? 0 : quiet + 1;
  schedule();
}
// Something probably changed: look soon, and start polling at the fast rate again.
function poke() {
  quiet = 0;
  if (!current || !dockShowing() || !visible()) return;
  clearTimeout(timer);
  timer = setTimeout(tick, 250); timer.unref?.();
}

// ── chrome: collapse, width, drawer ────────────────────────────────────────────────────────────────
function applyChrome() {
  if (!dock) return;
  const mobile = isMobile();
  if (!isNarrow()) openedNarrow = false;
  const shut = isCollapsed();
  dock.root.classList.toggle('is-collapsed', !mobile && shut);
  dock.root.classList.toggle('is-drawer-open', mobile && drawerOpen);
  document.body.classList.toggle('files-drawer-open', mobile && drawerOpen);
  dock.root.style.setProperty('--files-dock-w', clampWidth(width) + 'px');
  const showing = dockShowing();
  dock.expandStrip.setAttribute('aria-expanded', String(showing)); dock.toggle.setAttribute('aria-expanded', String(showing));
  dock.panel.hidden = !mobile && shut;
  dock.expandStrip.hidden = mobile || !shut;
  dock.handle.hidden = mobile || shut;
  dock.handle.setAttribute('aria-valuenow', String(clampWidth(width)));
  dock.handle.setAttribute('aria-valuemin', String(DOCK_MIN)); dock.handle.setAttribute('aria-valuemax', String(maxWidth()));
  dock.backdrop.hidden = !(mobile && drawerOpen);
  // The corner Layout select (narrow windows forced to the desktop layout) keeps clear of the strip or open panel.
  const clear = mobile ? 8 : (shut ? 34 : clampWidth(width)) + 8;
  document.documentElement.style.setProperty('--files-dock-clear', clear + 'px');
  // The corner select must cover nothing: with no room between the sidebar's edge and the dock, it steps aside
  // (Settings > Appearance still has the Layout control).
  const side = document.querySelector('.sidebar');
  const room = (window.innerWidth || 1200) - clear - (side && side.getBoundingClientRect ? side.getBoundingClientRect().right : 0);
  document.documentElement.classList.toggle('layout-select-crowded', room < 140);
  trapDrawer(mobile && drawerOpen);
}
// An open phone drawer is a modal dialog: the page behind it cannot take focus. (The sessions drawer is upstream's
// and stays as it is.)
const BEHIND = '#rp, .sidebar, .fork-mobile-nav';
// Only the open and close transitions touch `inert`, and each element gets back exactly the value it had: other code
// (the desktop layout keeps its hidden sidebar inert) owns the rest of the time.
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
// Back to whatever opened the drawer; that was a menu item that is hidden again, so fall back to the menu button.
function restoreFocus() {
  for (const target of [lastFocus, document.querySelector('.mobile-more'), dock.headerButton]) {
    if (target && target.isConnected) { target.focus(); if (document.activeElement === target) return; }
  }
}
export function disposeFilesDock() {
  dock?.observer?.disconnect(); if (dock) dock.observer = null;
  clearTimeout(timer); timer = null;
}
export function setCollapsed(next) {
  collapsed = !!next; write(PREF_OPEN, collapsed ? '0' : '1');
  openedNarrow = !collapsed && isNarrow();
  applyChrome(); onVisibility();
}
function setWidth(px, { persist = true } = {}) { width = clampWidth(px); if (persist) write(PREF_WIDTH, width); applyChrome(); }
function onVisibility() {
  if (dockShowing()) { if (current) { void refreshState(current); schedule(); } else show(store.active()); }
  else { clearTimeout(timer); timer = null; }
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
    // Closing: give focus back to where it came from rather than to a hidden control.
    if (dock.root.contains(document.activeElement)) { const back = lastFocus && lastFocus.isConnected ? lastFocus : null; if (back) back.focus(); else document.activeElement?.blur?.(); }
    return;
  }
  lastFocus = document.activeElement && !dock.root.contains(document.activeElement) ? document.activeElement : null;
  if (focus) focusTree();
}
export function focusTree() {
  if (!dock || !dockShowing()) return;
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
    try { handle.releasePointerCapture(pointerId); } catch { /* capture already gone */ }
    pointerId = null; write(PREF_WIDTH, clampWidth(width));
  };
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || dragging) return;
    dragging = true; pointerId = event.pointerId; startX = event.clientX; startWidth = clampWidth(width);
    document.body.classList.add('resizing');
    try { handle.setPointerCapture(pointerId); } catch { /* not capturable */ }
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

// ── build ──────────────────────────────────────────────────────────────────────────────────────────
function toolButton(name, label, iconName, action, extra) {
  const node = el('button'); node.type = 'button'; node.className = 'fdock-btn' + (extra ? ' ' + extra : '');
  node.title = label; node.setAttribute('aria-label', label); node.append(icon(iconName));
  node.onclick = action; dock.buttons[name] = node; return node;
}
const selectedPath = () => current?.selected || null;
// Dot-files follow the engine's own `showHidden` listing flag, as in the old Files pane. Other sessions pick the
// preference up when they are next shown (their cached listings are dropped).
function toggleHidden() {
  prefHidden = !prefHidden; write(PREF_HIDDEN, prefHidden ? '1' : '0');
  for (const state of states.values()) if (state !== current) for (const dir of state.dirs.values()) { dir.sig = ''; dir.seq++; }
  if (current) void refreshState(current, { force: true });
  paintToolbar();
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
  const tree = el('div', undefined, 'fdock-tree'); tree.setAttribute('role', 'tree'); tree.setAttribute('aria-label', 'Files');
  const sizer = el('div', undefined, 'fdock-sizer'); sizer.setAttribute('role', 'none'); tree.append(sizer);
  const status = el('div', '', 'fdock-status'); status.setAttribute('role', 'status');
  const empty = el('div', undefined, 'fdock-empty'); empty.append(el('strong', 'No session selected'), el('span', 'Select a session to browse its files.'));
  const upload = el('input'); upload.type = 'file'; upload.multiple = true; upload.hidden = true; upload.setAttribute('aria-label', 'Upload files');
  Object.assign(dock, { handle, expandStrip: strip, panel, title, slot, tree, sizer, status, upload, toggle: collapse });
  const guard = () => current;
  // Up and Session folder sit in the header around the folder name: no extra row, and Session folder showing is
  // itself the sign that the dock is above the session's working folder.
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
  tree.addEventListener('keydown', onTreeKey);
  tree.addEventListener('click', onTreeClick); tree.addEventListener('dblclick', onTreeDblClick); tree.addEventListener('contextmenu', onTreeContext);
  for (const type of ['pointerover', 'focusin']) tree.addEventListener(type, (event) => ensureTitle(event.target?.closest?.('.fdock-row')));
  // The window of rows follows the container's height: a taller panel draws the rows it can now show.
  if (typeof ResizeObserver === 'function') { dock.observer = new ResizeObserver(() => { if (current) renderTree(); }); dock.observer.observe(tree); }
  let scrollQueued = false;
  tree.addEventListener('scroll', () => { if (scrollQueued) return; scrollQueued = true; requestAnimationFrame(() => { scrollQueued = false; renderTree(); }); });
  upload.onchange = () => { const files = [...upload.files]; upload.value = ''; if (current) void uploadFiles(current, files, targetDir(current)); };
  dropTarget(root);
  panel.append(head, bar, bar2, slot, tree, status, empty);
  const backdrop = el('button', undefined, 'fdock-backdrop'); backdrop.type = 'button'; backdrop.setAttribute('aria-label', 'Close Files'); backdrop.onclick = () => closeDrawer();
  dock.backdrop = backdrop;
  root.append(handle, strip, panel, upload);
  main.append(backdrop, root);
  dragHandle(handle);
}
// Files dropped on a folder row (or the blank tree, meaning the target folder) upload there. The window's drop
// handling (drop.js on .main) would attach them to the terminal instead, so these events stop here.
function dropTarget(root) {
  let over = null;
  const mark = (row) => { if (over === row) return; over?.classList.remove('is-drop'); over = row; over?.classList.add('is-drop'); };
  const folderFor = (event) => {
    const rowNode = event.target?.closest?.('.fdock-row');
    const path = rowNode?.getAttribute('data-path');
    const row = path && current?.rows.get(path);
    return row ? { node: rowNode, path: row.entry.kind === 'directory' ? row.path : row.parent } : { node: null, path: current ? rootBase(current) : null };
  };
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) root.addEventListener(type, (event) => {
    if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
    event.preventDefault(); event.stopPropagation();
    // Over the collapsed strip nothing would show the upload, so it is refused rather than done unseen.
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

export function initFilesDock() {
  const main = document.querySelector('.main');
  if (!main || dock) return;
  // No saved choice: open on a window wide enough to give the terminal and a document their room, else collapsed.
  const saved = read(PREF_OPEN);
  collapsed = saved === '0';   // a narrow window collapses it without touching the choice (isCollapsed)
  const stored = parseInt(read(PREF_WIDTH), 10);
  width = Number.isFinite(stored) ? clampWidth(stored) : DOCK_DEFAULT;
  build(main);
  // A header entry for the phone layout, where the header's action menu is the toolbar (hidden on desktop by CSS).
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
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && isMobile() && drawerOpen && !event.defaultPrevented) { closeDrawer(); } });
  store.on('active', () => { show(store.active()); applyChrome(); });
  store.on('session:remove', (id) => { states.delete(id); if (current?.sid === id) show(store.active()); });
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
  // The phone layout comes and goes with a body class; the drawer and the column are different states.
  let wasMobile = isMobile();
  if (typeof MutationObserver === 'function') new MutationObserver(() => { if (isMobile() === wasMobile) return; wasMobile = isMobile(); applyChrome(); onVisibility(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  show(store.active());
}
