// Fork: tree flattening, virtualised row rendering and keyboard navigation for the Files dock.
import { el } from '../ui/files.js';
import { icon, join, rowKind } from './icons.js';
import { branchLabel, describeGit } from './git.js';

const MAX_DEPTH = 32;
const OVERSCAN = 30;

// `items` is every line of the tree in order (rows and notes); `list` only the rows (keyboard order).
export function flattenTree(state) {
  const items = [], list = [];
  const note = (text, level, error) => items.push({ note: text, level, error: !!error });
  const walk = (key, level, chain, ancestors) => {
    const dir = state.dirs.get(key);
    if (!dir?.entries) return;
    let position = 0;
    for (const entry of dir.entries) {
      const path = join(dir.base, entry.name);
      const child = entry.kind === 'directory' && state.expanded.has(path) ? state.dirs.get(path) : null;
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

function makeRow() {
  const node = el('div', undefined, 'fdock-row');
  node.setAttribute('role', 'treeitem');
  node.tabIndex = -1;
  node._chev = icon('chevron', 'fdock-chev');
  node._icon = icon('file', 'fdock-ic fdock-ic-file');
  node._name = el('span', undefined, 'fdock-name');
  node.append(node._chev, node._icon, node._name);
  return node;
}

// A repository root folder's quiet marker: a branch glyph and the branch (`@sha` detached, `· wt` for a linked
// worktree). Made only for rows that have one, so every other row keeps exactly its usual three children.
function paintGit(node, git) {
  if (!git) {
    if (node._git) { node._git.remove(); node._git = null; node.removeAttribute('aria-description'); }
    return;
  }
  if (!node._git) {
    node._git = el('span', undefined, 'fdock-git');
    node._git.setAttribute('aria-hidden', 'true');
    node._git._label = el('span', undefined, 'fdock-git-text');
    node._git.append(icon(git.kind === 'worktree' ? 'worktree' : 'branch', 'fdock-git-ic'), node._git._label);
    node.append(node._git);
  } else if (node._git._kind !== git.kind) {
    node._git.firstChild.replaceWith(icon(git.kind === 'worktree' ? 'worktree' : 'branch', 'fdock-git-ic'));
  }
  node._git._kind = git.kind;
  const label = branchLabel(git), wt = git.kind === 'worktree' ? 'wt' : git.kind === 'submodule' ? 'sub' : '';
  node._git._label.textContent = [label, wt].filter(Boolean).join(' · ');
  node._git.title = describeGit(git);
  node.setAttribute('aria-description', describeGit(git).split('\n')[0]);
}

function updateRow(state, node, row, top, focusable) {
  const entry = row.entry, isDir = entry.kind === 'directory', selected = state.selected === row.path;
  const git = isDir && state.git ? state.git.get(row.path) : null;
  node._row = row;
  const sig = `${row.level}|${row.size}|${row.pos}|${row.open}|${entry.name}|${entry.kind}|${entry.symlink ? 1 : 0}|${entry.size}|${entry.modified}|${git ? `${git.kind}:${git.branch}:${git.detached ? 1 : 0}:${git.of || ''}` : ''}`;
  if (node._sig !== sig) {
    paintGit(node, git);
    node._sig = sig; node.title = '';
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

export function renderVirtualTree(dock, state, height) {
  const tree = dock.tree;
  const items = state.items || (state.items = flattenTree(state).items);
  const hadFocus = tree.contains(document.activeElement);
  dock.sizer.style.height = items.length * height + 'px';
  const view = tree.clientHeight || 600, scrolled = tree.scrollTop || 0;
  const first = Math.max(0, Math.floor(scrolled / height) - OVERSCAN);
  const last = Math.min(items.length, Math.ceil((scrolled + view) / height) + OVERSCAN);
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

export function handleTreeKey(event, { state, dock, rowHeight, actions }) {
  // `/` and Ctrl+F (Cmd+F) search the file names, before the Ctrl/Meta early return below.
  if (state && !event.altKey && !event.shiftKey && ((event.key === '/' && !event.ctrlKey && !event.metaKey)
    || ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'f'))) { event.preventDefault(); actions.focusSearch(); return; }
  if (!state || event.ctrlKey || event.metaKey) return;
  if (event.altKey) {
    if (event.key === 'ArrowUp' && !event.shiftKey) { event.preventDefault(); void actions.goUp(state); }
    return;
  }
  const list = state.list || [];
  const at = state.selected || event.target?.closest?.('.fdock-row')?.getAttribute('data-path');
  const row = (at && state.rows.get(at)) || null, index = row ? row.n : -1;
  const go = (target) => { if (target) { event.preventDefault(); actions.select(state, target.path, { focus: true }); } };
  switch (event.key) {
    case 'ArrowDown': event.preventDefault(); go(list[index + 1] || (index < 0 ? list[0] : null)); break;
    case 'ArrowUp': go(list[index - 1]); break;
    case 'Backspace':
      if (event.shiftKey || dock.slot.firstChild) break;
      event.preventDefault(); void actions.goUp(state); break;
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
      if (row.entry.kind === 'directory') {
        if (!row.open) void actions.setExpanded(state, row.path, true);
        else go(list[index + 1]?.level > row.level ? list[index + 1] : null);
      }
      break;
    case 'ArrowLeft':
      if (!row) break;
      event.preventDefault();
      if (row.open) void actions.setExpanded(state, row.path, false);
      else go(state.rows.get(row.up));
      break;
    case 'Enter': if (row) { event.preventDefault(); actions.open(state, row.path); } break;
    case ' ': if (row) { event.preventDefault(); actions.select(state, row.path); } break;
    case 'F2': if (row) { event.preventDefault(); actions.rename(state, row.path); } break;
    case 'Delete': if (row) { event.preventDefault(); actions.remove(state, row.path); } break;
    case 'ContextMenu': if (row) { event.preventDefault(); actions.contextMenu(state, {}, row.path); } break;
    case 'F10': if (row && event.shiftKey) { event.preventDefault(); actions.contextMenu(state, {}, row.path); } break;
    default:
  }
}
