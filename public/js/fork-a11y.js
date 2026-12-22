// Fork: small keyboard and screen-reader helpers for upstream surfaces that were built for the mouse. Each is one
// call from the upstream file, so the logic lives here and the rebase diff stays a line per use.
const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';
const usable = (el) => !el.disabled && !el.hidden && el.tabIndex !== -1 && !(el.closest && el.closest("[hidden]"));

// The last focused element outside any popover menu: where a dialog opened from a menu item should hand focus back to.
let lastOutside = null;
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("focusin", (e) => { const t = e.target; if (t && t.nodeType !== 9 && !(t.closest && t.closest(".menu"))) lastOutside = t; }, true);
}

// A clickable div becomes a keyboard control: one tab stop, Enter and Space click it. Keys that come from a control
// inside it (a rename or menu button) stay with that control. `role` defaults to "button".
export function keyboardActivate(el, { role = "button", label } = {}) {
  if (role) el.setAttribute("role", role);
  if (label) el.setAttribute("aria-label", label);
  el.tabIndex = 0;
  el.addEventListener("keydown", (e) => {
    if (e.target !== el || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.click(); }
  });
  return el;
}

// Up/Down (and Home/End) move focus between the matching controls of a list. Typing keys inside a text field
// are never taken.
export function arrowNavigate(container, selector) {
  container.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    const t = e.target;
    if (!t || !t.closest || t.closest(selector) !== t) return;
    const items = [...container.querySelectorAll(selector)].filter((el) => el.offsetParent !== null || el.getClientRects?.().length);
    const i = items.indexOf(t);
    if (i < 0) return;
    let to = null;
    if (e.key === "ArrowDown") to = items[Math.min(i + 1, items.length - 1)];
    else if (e.key === "ArrowUp") to = items[Math.max(i - 1, 0)];
    else if (e.key === "Home") to = items[0];
    else if (e.key === "End") to = items[items.length - 1];
    if (to) { e.preventDefault(); to.focus(); }
  });
}

// A modal becomes a dialog: role, aria-modal and a name; focus moves in on open, Tab stays inside, and the
// release function (call it from the modal's close) hands focus back to what opened it.
export function dialogA11y(overlay, modal, label) {
  modal.setAttribute("role", "dialog"); modal.setAttribute("aria-modal", "true"); modal.setAttribute("aria-label", label);
  // Opened from a menu item, the focused element is already going away: return to what the menu came from.
  const at = document.activeElement;
  const opener = at && at.closest && at.closest(".menu") ? lastOutside : at;
  const focusable = () => { try { return [...modal.querySelectorAll(FOCUSABLE)].filter(usable); } catch { return []; } };
  overlay.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.defaultPrevented) return;
    const list = focusable();
    if (!list.length) { e.preventDefault(); return; }
    const first = list[0], last = list[list.length - 1], at = document.activeElement;
    if (e.shiftKey ? (at === first || !modal.contains(at)) : (at === last || !modal.contains(at))) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  });
  // After the modal's own focus (a filter box, a path field) had its chance: only if nothing inside has focus yet.
  const settle = () => { if (!modal.isConnected || modal.contains(document.activeElement)) return; const first = focusable()[0]; if (first) first.focus(); };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(settle)); else settle();
  return () => { if (opener && opener.isConnected && opener.focus && !modal.contains(opener)) opener.focus(); };
}
