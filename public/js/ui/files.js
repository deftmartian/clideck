import { dialogA11y } from '../fork-a11y.js';
// The unsaved-text recovery window. The Files browser itself is the right-hand dock (public/js/fork-files-dock.js).
export const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
function button(text, action) {
  const node = el('button'); node.type = 'button'; node.onclick = action; node.setAttribute('aria-label', text);
  node.append(el('span', text, 'files-label'));
  return node;
}
export function recoverEditor(path, value, eol, reason = 'The session closed.') {
  const overlay = el('div', undefined, 'files-recovery');
  const dialog = el('section'); dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Unsaved file recovery');
  const heading = el('h2', 'Unsaved file edits');
  const explanation = el('p', `${reason} Your edits to ${path} are still here. Copy or download them before closing this recovery window.`);
  const text = el('textarea'); text.value = value; text.readOnly = true; text.setAttribute('aria-label', 'Recovered file text');
  const warn = event => { event.preventDefault(); event.returnValue = ''; };
  window.addEventListener('beforeunload', warn);
  const actions = el('div', undefined, 'files-toolbar');
  // Closing asks inline: a second step in the window itself, not a browser dialog.
  const sure = el('div', undefined, 'files-toolbar files-form-hint-row'); sure.hidden = true;
  let release = null;
  const closeNow = button('Close anyway', () => { window.removeEventListener('beforeunload', warn); overlay.remove(); if (release) release(); });
  const keep = button('Keep window', () => { sure.hidden = true; text.focus(); });
  sure.append(el('span', 'Close without copying or downloading? The text cannot be recovered afterwards.', 'files-form-hint'),
    closeNow, keep);
  actions.append(button('Download unsaved text', () => {
    const url = URL.createObjectURL(new Blob([value.replace(/\n/g, eol)], {type:'text/plain;charset=utf-8'}));
    const link = el('a'); link.href = url; link.download = path.split(/[\\/]/).pop() + '.unsaved.txt';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }), button('Close recovery', () => { sure.hidden = false; keep.focus(); /* the safe choice, not the destructive one */ }));
  dialog.append(heading, explanation, text, actions, sure); overlay.append(dialog); document.body.append(overlay); release = dialogA11y(overlay, dialog, 'Unsaved file recovery'); text.focus();
}
