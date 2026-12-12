// Fork: inline action forms and context menu for the Files dock (replaces browser dialogs).
import { el } from '../ui/files.js';
import { openMenu } from '../ui/menu.js';

function formButton(text, action, className) {
  const node = el('button', text, className);
  node.type = 'button';
  node.onclick = action;
  return node;
}

export function openNameForm(slot, returnFocus, { label, initial, submit, hint }) {
  const close = (form) => { form.remove(); returnFocus(); };
  const form = el('form', undefined, 'fdock-form');
  const field = el('input');
  field.setAttribute('aria-label', label);
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.value = initial;
  field.placeholder = label;
  const cancel = formButton('Cancel', () => close(form));
  if (hint) form.append(el('span', hint, 'fdock-hint'));
  form.append(field, el('div', undefined, 'fdock-form-row'));
  form.lastElementChild.append(formButton('Confirm', () => form.requestSubmit(), 'fdock-primary'), cancel);
  form.onsubmit = (event) => { event.preventDefault(); if (field.value) submit(field.value, form); };
  form.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); close(form); } });
  slot.replaceChildren(form);
  field.focus();
  field.select();
}

export function openConfirmForm(slot, returnFocus, { message, label, accept, decline }) {
  const close = (form) => { form.remove(); returnFocus(); };
  const form = el('form', undefined, 'fdock-form');
  const row = el('div', undefined, 'fdock-form-row');
  const cancel = formButton('Cancel', () => { close(form); if (decline) decline(); });
  row.append(formButton(label, () => form.requestSubmit(), 'fdock-danger'), cancel);
  form.append(el('span', message, 'fdock-hint'), row);
  form.onsubmit = (event) => { event.preventDefault(); form.remove(); accept(); };
  form.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); close(form); if (decline) decline(); } });
  slot.replaceChildren(form);
  cancel.focus();
}

export function openRowContextMenu(dock, state, event, path, actions) {
  const row = path ? state.rows.get(path) : null;
  const isDir = !row || row.entry.kind === 'directory';
  const items = [];
  const later = (fn) => () => setTimeout(fn, 0);
  if (row) items.push({ label: isDir ? (row.open ? 'Collapse' : 'Expand') : 'Open', onSelect: later(() => actions.open(state, path)) });
  items.push(
    { label: isDir ? 'New file here' : 'New file beside it', onSelect: later(() => actions.create(state, 'file')) },
    { label: isDir ? 'New folder here' : 'New folder beside it', onSelect: later(() => actions.create(state, 'directory')) },
    { label: 'Upload here…', onSelect: later(() => dock.upload.click()) },
  );
  if (row && isDir) items.push({ label: 'Search in this folder', onSelect: later(() => actions.searchIn(state, path)) });
  if (row) {
    items.push({ separator: true });
    if (!isDir) items.push({ label: 'Download', onSelect: later(() => actions.download(state, path)) });
    items.push(
      { label: 'Insert path in terminal', onSelect: later(() => actions.insertPath(state, path)) },
      { label: 'Rename…', onSelect: later(() => actions.rename(state, path)) },
      { label: 'Move…', onSelect: later(() => actions.move(state, path)) },
      { label: 'Delete…', danger: true, onSelect: later(() => actions.remove(state, path)) },
    );
  }
  items.push({ separator: true }, { label: 'Refresh', onSelect: later(() => actions.refresh(state)) });
  const point = event.clientX != null ? { x: event.clientX, y: event.clientY } : (dock.nodes.get(path) || dock.tree);
  const returnTo = (path && dock.nodes.get(path)) || dock.tree;
  openMenu(point, items, { returnFocus: returnTo, pointerReturnFocus: returnTo, sourceEvent: event });
}
