// Fork: keyboard access to the tab strips (the Terminal tab and document tabs, in every group).
//
// The strips are rebuilt on every render, so the roving tabindex is applied after each rebuild: the selected tab
// is the one tab stop, the others are reachable with the arrow keys. Arrow keys, Home and End move focus only
// (selecting a tab can move the keyboard into the terminal); Enter or Space selects, Delete closes a document tab.
// A rebuild that happens while a tab has focus hands the focus to the rebuilt tab, so the keyboard is never dropped.
const wired = new WeakSet();
const TERM = "__terminal__";
const keyOf = (tab) => (tab.dataset && tab.dataset.itemId) || (tab.classList.contains("cd-tab-term") ? TERM : null);
const tabsOf = (strip) => [...strip.querySelectorAll(".cd-tab")];

function rove(strip, to) {
  for (const tab of tabsOf(strip)) tab.tabIndex = tab === to ? 0 : -1;
}

function onKey(event, strip) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
  const tab = event.target;
  if (!tab || !tab.classList || !tab.classList.contains("cd-tab")) return;   // keys from the close button or toolbar are theirs
  const tabs = tabsOf(strip), i = tabs.indexOf(tab);
  if (i < 0) return;
  let to = null;
  if (event.key === "ArrowRight") to = tabs[(i + 1) % tabs.length];
  else if (event.key === "ArrowLeft") to = tabs[(i - 1 + tabs.length) % tabs.length];
  else if (event.key === "Home") to = tabs[0];
  else if (event.key === "End") to = tabs[tabs.length - 1];
  if (to) { event.preventDefault(); rove(strip, to); to.focus({ preventScroll: false }); return; }
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); tab.click(); return; }
  if (event.key === "Delete") {
    const close = tab.querySelector(".cd-tab-x");
    if (close) { event.preventDefault(); close.click(); }
  }
}

// Call before a strip is emptied: the key of the tab that holds focus, or null.
export function focusedTabKey(strip) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const tab = active && active.classList && active.classList.contains("cd-tab") && strip.contains(active) ? active : null;
  return tab ? keyOf(tab) : null;
}

// Call after a strip is rebuilt. `focusKey` is what focusedTabKey returned before the rebuild.
export function settleTabs(strip, focusKey) {
  if (!wired.has(strip)) { wired.add(strip); strip.addEventListener("keydown", (event) => onKey(event, strip)); }
  const tabs = tabsOf(strip);
  if (!tabs.length) return;
  const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true") || tabs[0];
  rove(strip, selected);
  if (focusKey == null) return;
  const same = tabs.find((tab) => keyOf(tab) === focusKey) || selected;
  rove(strip, same);
  same.focus({ preventScroll: true });
}
