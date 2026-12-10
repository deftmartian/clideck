// Fork: name search for the Files dock. A field, a scope chip, a results listbox and a status line.
// The server (src/fork/file-search.js, GET /api/files/search) keeps a name index per folder and may answer
// before it has finished (`complete: false`); this module asks again every REASK ms while the query is unchanged.
//
// Per-session state lives in `state.search` (see newSearchState), so a session switch restores the query.
// The dock (fork-files-dock.js) owns everything else and is reached through `host`.
import { el } from '../ui/files.js';
import { openMenu } from '../ui/menu.js';
import { fetchJson } from '../fork-util.js';
import { icon, baseName, parentOf } from './icons.js';

export const DEBOUNCE = 150, REASK = 600, LIMIT = 100;

export const newSearchState = () => ({ query: '', scope: null, all: false, data: null, active: 0, note: '', seq: 0 });
export const isSearching = (state) => !!state?.search && state.search.query.trim() !== '';

const KIND_ICON = { directory: 'folder', link: 'link', file: 'file' };
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

// host: { current(), showing(), connected(), rootOf(state), hidden(), reveal(state, path, base), open(state, item, pin),
//         pickFolder(start, done), selectedFolder(state), focusTree(), refresh(state) }
export function createSearch(host, { chord = '' } = {}) {
  const node = el('div', undefined, 'fdock-search');
  const input = el('input', undefined, 'fdock-search-input');
  input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false; input.autocapitalize = 'off';
  input.placeholder = 'Search file names'; input.title = chord ? `Search file names (${chord})` : 'Search file names';
  input.setAttribute('aria-label', 'Search file names'); input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-controls', 'fdock-results');
  input.setAttribute('aria-keyshortcuts', 'Control+Alt+P /');
  const clear = el('button', undefined, 'fdock-btn fdock-search-clear'); clear.type = 'button'; clear.hidden = true;
  clear.title = 'Clear search (Esc)'; clear.setAttribute('aria-label', 'Clear search'); clear.append(icon('close'));
  const scopeButton = el('button', undefined, 'fdock-chip'); scopeButton.type = 'button';
  scopeButton.setAttribute('aria-haspopup', 'menu'); scopeButton.setAttribute('aria-label', 'Search scope');
  const status = el('div', undefined, 'fdock-search-status'); status.setAttribute('role', 'status');
  const row = el('div', undefined, 'fdock-search-row'); row.append(input, clear);
  node.append(row, scopeButton, status);
  const results = el('div', undefined, 'fdock-results'); results.id = 'fdock-results'; results.hidden = true;
  results.setAttribute('role', 'listbox'); results.setAttribute('aria-label', 'Search results'); results.tabIndex = -1;

  // What the results list shows (folder, then each path and rel, NUL-separated: no file name can hold a NUL) and
  // which line is active, kept apart so a name with any character in it, `|` included, cannot blur the two.
  let timer = null, again = null, inflight = null, paintedList = null, paintedActive = -1;
  const current = () => host.current();
  const rootFor = (state) => state.search.scope || host.rootOf(state);

  function stop() {
    clearTimeout(timer); clearTimeout(again); timer = again = null;
    if (inflight) { inflight.abort(); inflight = null; }
  }

  // ── asking ───────────────────────────────────────────────────────────────────────────────────────
  function run(state) {
    const s = state.search, query = s.query.trim();
    stop();
    const seq = ++s.seq;
    if (!query) { s.data = null; s.note = ''; if (current() === state) paint(state); return; }
    if (!host.connected()) { s.note = 'Reconnect before searching.'; if (current() === state) paint(state); return; }
    const root = rootFor(state), controller = new AbortController();
    inflight = controller;
    const params = new URLSearchParams({ sessionId: state.sid, root, q: query, hidden: host.hidden() ? '1' : '0', all: s.all ? '1' : '0', limit: String(LIMIT) });
    const stale = () => s.seq !== seq || s.query.trim() !== query;
    const later = () => {
      if (stale() || current() !== state || !host.showing()) return;
      again = setTimeout(() => { again = null; if (!stale()) run(state); }, REASK); again.unref?.();
    };
    fetchJson(`/api/files/search?${params}`, { signal: controller.signal, credentials: 'same-origin' }).then((answer) => {
      if (inflight === controller) inflight = null;
      if (stale()) return;
      s.data = { ...answer, q: query, base: root }; s.note = '';
      if (s.active >= answer.results.length) s.active = Math.max(0, answer.results.length - 1);
      if (current() === state) paint(state);
      if (!answer.complete) later();
    }, (error) => {
      if (inflight === controller) inflight = null;
      if (controller.signal.aborted || stale()) return;
      if (error.retry) { s.note = 'Search is busy indexing other folders. Trying again…'; if (current() === state) paint(state); later(); return; }
      s.note = error.message || 'Search failed.'; s.data = null;
      if (current() === state) paint(state);
    });
  }
  function schedule(state) {
    clearTimeout(timer);
    const s = state.search;
    s.seq++;   // an answer for the text before this keystroke must not be drawn
    if (inflight) { inflight.abort(); inflight = null; }
    clearTimeout(again); again = null;
    timer = setTimeout(() => { timer = null; run(state); }, DEBOUNCE); timer.unref?.();
  }

  // ── drawing ──────────────────────────────────────────────────────────────────────────────────────
  function statusLine(state) {
    const s = state.search, d = s.data;
    if (s.note) return { text: s.note };
    if (!isSearching(state)) return { text: '' };
    if (!d) return { text: 'Searching…' };
    const parts = [];
    if (!d.complete) parts.push(`Indexing… ${plural(d.indexed, 'name')} so far.`);
    else if (!d.total) parts.push(`No names match in ${baseName(d.base)}.`);
    else if (d.more) parts.push(`Showing ${d.results.length} of ${d.total.toLocaleString()}. Type more to narrow.`);
    else parts.push(plural(d.total, 'result') + '.');
    if (d.truncated) parts.push('This folder is too large to index fully. Search a narrower folder.');
    const skipped = !s.all && d.skipped?.length ? d.skipped : null;
    if (skipped) parts.push(`Skipped ${skipped.join(', ')}.`);
    return { text: parts.join(' '), include: !!skipped };
  }
  function paintStatus(state) {
    const { text, include } = statusLine(state);
    const sig = text + '|' + (include ? 1 : 0);
    if (status._sig === sig) return;
    status._sig = sig; status.textContent = text;
    if (include) {
      const button = el('button', 'Include', 'fdock-link'); button.type = 'button'; button.title = 'Search the skipped folders too';
      // The session shown at click time, not the one this button was drawn for: an identical status line in
      // another session is not redrawn, so this button can outlive a session switch.
      button.onclick = () => { const active = current(); if (!active) return; const s = active.search; s.all = true; s.data = null; input.focus(); run(active); };
      status.append(button);
    }
    status.hidden = !text;
  }
  function paintResults(state) {
    const s = state.search, list = isSearching(state) && s.data ? s.data.results : [];
    // rel is part of the key: a scope change can answer with the same paths under another folder (other dir labels).
    const key = `${s.data?.root || ''}\0${list.map((r) => `${r.path}\0${r.rel}`).join('\0')}`;
    if (key === paintedList && s.active === paintedActive) return;
    const same = key === paintedList;
    paintedList = key; paintedActive = s.active;
    if (!same) {
      results.replaceChildren(...list.map((item, i) => {
        const line = el('div', undefined, 'fdock-res'); line.id = `fdock-res-${i}`; line.setAttribute('role', 'option');
        line.setAttribute('data-i', String(i)); line.setAttribute('aria-label', item.rel); line.title = item.path;
        const dir = item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : '';
        line.append(icon(KIND_ICON[item.kind] || 'file', `fdock-ic fdock-ic-${KIND_ICON[item.kind] || 'file'}`), el('span', item.name, 'fdock-res-name'));
        if (dir) line.append(el('span', dir, 'fdock-res-dir'));
        return line;
      }));
    }
    let activeNode = null;
    for (const line of results.children) {
      const on = Number(line.getAttribute('data-i')) === s.active;
      if (on) activeNode = line;
      line.classList.toggle('is-active', on); line.setAttribute('aria-selected', String(on));
    }
    if (list.length && activeNode) { input.setAttribute('aria-activedescendant', activeNode.id); activeNode.scrollIntoView?.({ block: 'nearest' }); }
    else input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', String(list.length > 0));
  }
  function paint(state) {
    if (!state) { node.hidden = true; results.hidden = true; host.treeHidden(false); return; }
    node.hidden = false;
    const s = state.search, searching = isSearching(state), base = rootFor(state);
    if (input.value !== s.query) input.value = s.query;
    clear.hidden = !s.query;
    scopeButton.textContent = `in ${baseName(base)}`; scopeButton.title = `Search in ${base}. Click to change.`;
    host.treeHidden(searching);
    results.hidden = !searching;
    paintResults(state);
    paintStatus(state);
  }

  // ── choosing a result ────────────────────────────────────────────────────────────────────────────
  function move(state, delta) {
    const s = state.search, count = s.data?.results.length || 0;
    if (!count) return;
    s.active = Math.max(0, Math.min(count - 1, s.active + delta));
    paintResults(state);
  }
  function activate(state, index, { pin }) {
    const s = state.search, item = s.data?.results[index];
    if (!item) return;
    s.active = index;
    if (item.kind === 'directory') {
      const base = s.data.base;
      s.query = ''; s.data = null; s.note = ''; stop(); s.seq++;
      paint(state);
      void host.reveal(state, item.path, base);
      return;
    }
    if (item.kind === 'link' && !pin) { paintResults(state); return; }   // like the tree: a click on a link only selects
    paintResults(state);
    host.open(state, item, pin);
  }
  function setQuery(state, text, { focusTree = false } = {}) {
    const s = state.search;
    s.query = text; s.active = 0; s.note = ''; s.data = text.trim() ? s.data : null;
    if (!text.trim()) { stop(); s.seq++; }
    paint(state);
    if (focusTree) host.focusTree();
    else if (!text.trim()) input.focus();
  }

  input.addEventListener('input', () => {
    const state = current();
    if (!state) return;
    const s = state.search;
    s.query = input.value; s.active = 0; s.note = '';
    if (!s.query.trim()) { stop(); s.seq++; const had = s.data; s.data = null; paint(state); if (had) host.refresh(state); return; }
    paint(state);
    schedule(state);
  });
  input.addEventListener('keydown', (event) => {
    const state = current();
    if (!state || event.isComposing) return;
    const bare = !event.ctrlKey && !event.metaKey && !event.altKey;
    switch (event.key) {
      case 'ArrowDown': if (bare) { event.preventDefault(); move(state, 1); } break;
      case 'ArrowUp': if (bare) { event.preventDefault(); move(state, -1); } break;
      case 'PageDown': event.preventDefault(); move(state, 8); break;
      case 'PageUp': event.preventDefault(); move(state, -8); break;
      case 'Enter': event.preventDefault(); activate(state, state.search.active, { pin: true }); break;
      case 'Escape': {
        event.preventDefault(); event.stopPropagation();
        const had = isSearching(state);
        state.search.query = ''; state.search.data = null; state.search.note = ''; stop(); state.search.seq++;
        paint(state);
        if (had) host.refresh(state);
        host.focusTree();
        break;
      }
      default:
    }
  });
  clear.onclick = () => { const state = current(); if (state) { setQuery(state, ''); host.refresh(state); } };
  results.addEventListener('mousedown', (event) => event.preventDefault());   // focus stays in the field
  const indexOf = (event) => { const line = event.target?.closest?.('.fdock-res'); return line ? Number(line.getAttribute('data-i')) : -1; };
  results.addEventListener('click', (event) => { const state = current(), i = indexOf(event); if (state && i >= 0) activate(state, i, { pin: false }); });
  results.addEventListener('dblclick', (event) => { const state = current(), i = indexOf(event); if (state && i >= 0) activate(state, i, { pin: true }); });

  // ── scope ────────────────────────────────────────────────────────────────────────────────────────
  // A new folder starts on the skip list again ("Include" was a choice for the folder it was made in). `state` may
  // no longer be the session on screen (Choose folder… answers after the person switched): then only its state
  // changes, and showing it again asks (show() runs a search that has no answer).
  function setScope(state, path) {
    const s = state.search;
    s.scope = path && path !== host.rootOf(state) ? path : null;
    s.data = null; s.note = ''; s.active = 0; s.all = false; s.seq++;
    if (current() !== state) return;
    paint(state);
    if (isSearching(state)) run(state);
  }
  scopeButton.onclick = () => {
    const state = current();
    if (!state) return;
    const base = rootFor(state), selected = host.selectedFolder(state), parent = parentOf(base);
    const items = [
      { label: `This view's folder (${baseName(host.rootOf(state))})`, onSelect: () => setScope(state, null) },
      { label: selected ? `Selected folder (${baseName(selected)})` : 'Selected folder', disabled: !selected, onSelect: () => setScope(state, selected) },
      { label: `Session folder (${baseName(state.cwd)})`, onSelect: () => setScope(state, state.cwd) },
      { label: parent !== base ? `Parent folder (${baseName(parent)})` : 'Parent folder', disabled: parent === base, onSelect: () => setScope(state, parent) },
      { separator: true },
      { label: 'Choose folder…', onSelect: () => setTimeout(() => host.pickFolder(base, (path) => { if (path) setScope(state, path); }), 0) },
    ];
    openMenu(scopeButton, items, { returnFocus: scopeButton, sourceEvent: null });
  };

  return {
    node, results, input,
    // Called when the dock shows a session (or none).
    show(state) {
      stop(); paintedList = null; paintedActive = -1; status._sig = '';
      paint(state);
      if (state && isSearching(state) && (!state.search.data || !state.search.data.complete)) run(state);
    },
    pause: stop,
    // The dock's own root moved (Up, Session folder, reroot): a search that follows the view asks again.
    rootChanged(state) {
      if (state.search.scope) return;
      state.search.data = null; paint(state);
      if (isSearching(state)) run(state);
    },
    // Dot-files shown or hidden: the same query has other answers.
    refilter(state) { if (state && isSearching(state)) { state.search.data = null; run(state); } },
    focus({ select = true } = {}) { input.focus(); if (select) input.select?.(); },
    hasFocus: () => document.activeElement === input,
    // "Search in this folder" from the tree's menu.
    searchIn(state, path) { setScope(state, path); input.focus(); input.select?.(); },
    setQuery,
  };
}
