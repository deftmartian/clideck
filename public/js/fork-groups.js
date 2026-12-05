// Tab groups (fork). A session's main pane holds 1–3 groups of tabs in one flat row. Each group has its own
// strip and its own active tab, and exactly one group is focused. Any tab can sit in any group, the agent
// terminal included (it is movable, never closable).
//
// NOTHING IS EVER RE-PARENTED. Every tab body stays a direct child of #pane-body, as content-dock keeps it; a
// group is only a CSS grid column. Moving a tab changes one style property, so an <iframe> never reloads and
// xterm never remounts. Strips, dividers and the drag ghost are extra #pane-body children holding no content.
//
// One group is the upstream single-strip pane, exactly: the strip is #pane-tabs, no grid, no dividers, and no
// storage is touched. That is what keeps content-dock's own code and its fake-DOM suites valid.
import { store } from "./store.js";
import { h } from "./util.js";
import { FIXED_CHORDS, withChord } from "./fork-keys.js";
import { initTabDrag } from "./ui/tab-drag.js";
import { openMenu } from "./ui/menu.js";
import {
  TERMINAL_TAB, MAX_GROUPS, MIN_GROUP_PX, DIVIDER_PX,
  nextClock, round, newGroup, validGroup, tabCount, mergedTogether,
  shownGroup, displayGroups, insertGroup, normalize as normalizeModel,
  reorderItem, activateNeighbour, terminalFocused, isGroupChrome,
} from "./groups/model.js";
import {
  loadLayout, hydrateEntry, markDirty as markStorageDirty, flushDirty,
  snapshotLayout as snapshotStorageLayout, forgetLayout, sweepOrphanLayouts,
  registerRestorer, hasRestorers, restoreTabs,
} from "./groups/storage.js";
import {
  PLACEMENTS, previewPlacement, setPreviewPlacement, placementSettingRow,
  recordWindowDrop, noteDropTarget as notePlacementDropTarget,
  placeItem as placeModelItem, placeTab as placeModelTab,
} from "./groups/placement.js";
import { createDividerController } from "./groups/divider.js";
import { createCrossDragController } from "./groups/drag.js";

export {
  TERMINAL_TAB, PLACEMENTS, previewPlacement, setPreviewPlacement, placementSettingRow,
  shownGroup, terminalFocused, isGroupChrome, activateNeighbour,
  forgetLayout, registerRestorer,
};

const POLL_MS = 250;

let docks = null, render = () => {}, tabsEl = null, bodyEl = null, termPanel = null;
let initialized = false;
let cap = 1;                                   // groups the pane can show side by side (last measurement)
let view = [], viewEntry = null;               // what the last render put on screen
const strips = [], dividers = [];
let grouped = false, blurPoll = 0, lastActive = null;

const isMobile = () => !!(document.body && document.body.classList && document.body.classList.contains("mobile-ui"));
const canGroup = () => cap >= 2;
const clearStripClasses = (strip) => strip.classList.remove("drop-armed", "drop-over", "cd-drop-end", "cd-drop-after");

const dividerCtl = createDividerController({
  bodyEl: () => bodyEl,
  dividers: () => dividers,
  view: () => view,
  viewEntry: () => viewEntry,
  applyTemplate,
  markDirty,
});

const dragCtl = createCrossDragController({
  bodyEl: () => bodyEl,
  tabsEl: () => tabsEl,
  strips: () => strips,
  grouped: () => grouped,
  cap: () => cap,
  isMobile,
  view: () => view,
  viewEntry: () => viewEntry,
  moveTab,
});

export function initGroups(options) {
  ({ docks, render, tabsEl, bodyEl, termPanel } = options);
  if (!bodyEl || initialized) return;
  initialized = true;
  // A group gains focus on any gesture inside it. A click into a preview never reaches this document, but the
  // window loses focus to the frame, which is how that case is caught.
  bodyEl.addEventListener("pointerdown", onBodyGesture, true);
  bodyEl.addEventListener("focusin", onBodyGesture);
  // Moving from one frame straight into another fires nothing in this document, so while the window is blurred
  // the focused element is watched; the preview bridge's "pointer" message (focusItemGroup) covers previews.
  window.addEventListener("blur", () => { setTimeout(checkActiveFrame, 0); startBlurPoll(); });
  window.addEventListener("focus", stopBlurPoll);
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopBlurPoll(); });
  window.addEventListener("keydown", onKey, true);
  tabsEl.addEventListener("pointerdown", dragCtl.onTerminalPointerDown);
  store.on("session:add", (id) => { const s = store.sessions.get(id); if (s && s.live !== false && hasRestorers()) setTimeout(() => restoreTabs(id), 0); });
  store.on("sessions:inventory", (ev) => { if (Array.isArray(ev?.ids)) sweepOrphanLayouts(new Set(ev.ids), docks); });
  window.addEventListener("pagehide", () => flush(false));
  // The names of files being dropped, read before drop.js handles the same event (capture on the window).
  window.addEventListener("drop", recordWindowDrop, true);
  // A width crossing changes how many groups fit. One group renders the same at any width, so it is left alone
  // (a render would refocus the terminal).
  const refit = () => {
    const was = cap; cap = measure();
    if (cap === was) return;
    const entry = docks && docks.get(store.activeId);
    if (entry && entry.groups.length > 1) render();
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(refit).observe(bodyEl);
  if (typeof MutationObserver === "function" && document.body) {
    new MutationObserver(refit).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }
}

// ── the entry ────────────────────────────────────────────────────────────────────────────────────────────
// content-dock's per-session record gains groups. `activeId` stays a plain-looking property so every upstream
// assignment keeps its meaning: reading it gives the FOCUSED group's active tab; writing a document activates
// it in its own group without moving focus; writing TERMINAL_TAB fronts the terminal and focuses its group.
export function newEntry(sid) {
  const entry = { sid, items: [], groups: [newGroup(null, 1)], termGroup: 0, focus: 0, dir: "row", saved: null, restoreUntil: 0 };
  Object.defineProperty(entry, "activeId", {
    enumerable: true,
    get() { const g = entry.groups[entry.focus] || entry.groups[0]; return g ? g.activeId : null; },
    set(id) { activate(entry, id); },
  });
  hydrateEntry(entry, loadLayout(sid));
  return entry;
}

const placeItem = (entry, item, replay, ev) => placeModelItem(entry, item, replay, ev, cap);
export function normalize(entry) { normalizeModel(entry, placeItem); }
export function pruneEntry(entry) { normalize(entry); }
export function placeTab(entry, item, ev) { return placeModelTab(entry, item, ev, cap); }

function activate(entry, id) {
  if (!validGroup(entry, entry.termGroup)) normalize(entry);
  if (id === TERMINAL_TAB) {
    const g = entry.groups[entry.termGroup];
    g.activeId = TERMINAL_TAB; g.at = nextClock(); entry.focus = entry.termGroup;
    return;
  }
  const item = id == null ? null : entry.items.find((it) => it.id === id);
  if (!item) { (entry.groups[entry.focus] || entry.groups[0]).activeId = id; return; }
  if (!validGroup(entry, item.group)) placeItem(entry, item, false);
  const g = entry.groups[item.group];
  g.activeId = id; g.at = g.docAt = item.at = nextClock();
  // Groups merged into one strip behave as one group there: what you select in it is what you see.
  if (mergedTogether(entry, item.group, entry.focus, cap)) entry.focus = item.group;
}

// ── what is on screen ────────────────────────────────────────────────────────────────────────────────────
function measure() {
  if (isMobile()) return 1;
  const width = bodyEl && bodyEl.getBoundingClientRect ? bodyEl.getBoundingClientRect().width || 0 : 0;
  return Math.max(1, Math.min(MAX_GROUPS, Math.floor(width / MIN_GROUP_PX)));
}

// The groups to draw for this render: [{ groups, term, items, activeId }]. One when there is nothing open.
export function groupView(entry) {
  cap = measure();
  viewEntry = entry || null;
  if (!entry || !entry.items.length) return (view = [{ groups: [0], term: true, items: [], activeId: TERMINAL_TAB }]);
  normalize(entry);
  view = displayGroups(entry, cap);
  return view;
}

// Active tabs of every group on screen (a document can be read along while you type in another group).
export function shownIds(entry) {
  if (!entry || !entry.groups.length) return new Set();
  if (entry.groups.length === 1) return new Set([entry.groups[0].activeId]);
  return new Set(displayGroups(entry, cap).map((v) => v.activeId));
}

// The tabs that share a strip with this one, in strip order — the scope of "Close tabs to the right / all".
export function groupPeers(entry, item) {
  const v = viewEntry === entry ? view.find((d) => d.groups.includes(item.group)) : null;
  return entry.items.filter((it) => (v ? v.groups.includes(it.group) : it.group === item.group));
}

// The strips for this render: [#pane-tabs] for one group (and the grid torn down), else one strip per group in
// #pane-body's grid with a divider between neighbours.
export function layoutGroups(entry) {
  if (view.length < 2) { if (grouped) teardown(); return [tabsEl]; }
  grouped = true;
  tabsEl.replaceChildren();
  bodyEl.classList.add("cd-grouped");
  while (strips.length < view.length) strips.push(makeStrip());
  while (dividers.length < view.length - 1) dividers.push(dividerCtl.makeDivider());
  strips.forEach((s, d) => { if (d >= view.length) { clearStripClasses(s); s.remove(); } });
  dividers.forEach((s, d) => { if (d >= view.length - 1) s.remove(); });
  const first = [...bodyEl.children].find((n) => !isGroupChrome(n)) || null;
  view.forEach((v, d) => {
    const strip = strips[d];
    strip.style.gridColumn = String(2 * d + 1);
    strip.setAttribute("aria-label", "Group " + (v.groups[0] + 1));
    if (strip.parentNode !== bodyEl) bodyEl.insertBefore(strip, first);
    const divider = dividers[d];
    if (d < view.length - 1) {
      divider.style.gridColumn = String(2 * d + 2);
      if (divider.parentNode !== bodyEl) bodyEl.insertBefore(divider, first);
    }
  });
  applyTemplate(entry);
  paintFocus(entry);
  return strips.slice(0, view.length);
}

function teardown() {
  grouped = false;
  dividerCtl.cancelDividerDrag();
  stopBlurPoll();
  for (const strip of strips) { clearStripClasses(strip); strip.remove(); }
  for (const el of dividers) el.remove();
  bodyEl.classList.remove("cd-grouped");
  bodyEl.style.gridTemplateColumns = "";
  for (const n of [...bodyEl.children]) if (n.style && n.style.gridColumn) n.style.gridColumn = "";
}

// Puts a visible tab body in its group's column (row 2 comes from the stylesheet). With one group, a body that
// was placed while another session was split loses its stale column.
export function placeBody(node, d) {
  if (!node || !node.style) return;
  if (grouped) node.style.gridColumn = String(2 * d + 1);
  else if (node.style.gridColumn) node.style.gridColumn = "";
}

function applyTemplate(entry) {
  if (!grouped || !entry) return;
  bodyEl.style.gridTemplateColumns = view
    .map((v) => "minmax(0," + round(v.groups.reduce((sum, g) => sum + entry.groups[g].size, 0)) + "fr)")
    .join(" " + DIVIDER_PX + "px ");
}

function paintFocus(entry) {
  if (!grouped) return;
  strips.forEach((s, d) => s.classList.toggle("focused", !!view[d] && !!entry && view[d].groups.includes(entry.focus)));
}

function makeStrip() {
  const strip = h("div", "cd-tabs cd-group-strip");
  strip.setAttribute("role", "tablist");
  initTabDrag(strip, { commit: (from, to) => reorder(strip, from, to), escape: escapeTabDrag });
  strip.addEventListener("pointerdown", dragCtl.onTerminalPointerDown);
  strip.addEventListener("pointerdown", (e) => {
    if (e.target && e.target.closest && e.target.closest(".cd-tab")) return;   // a tab click focuses its own group
    const v = view[strips.indexOf(strip)];
    if (v && viewEntry && !v.groups.includes(viewEntry.focus)) focusGroup(viewEntry, shownGroup(viewEntry, v.groups));
  });
  strip.addEventListener("contextmenu", (e) => {
    if (e.target !== strip || !viewEntry || viewEntry.groups.length < 2) return;
    e.preventDefault();
    const entry = viewEntry;
    openMenu({ x: e.clientX, y: e.clientY }, [{ label: "Merge all groups", onSelect: (ctl) => { ctl.close(); mergeAll(entry); } }], { align: "start" });
  });
  return strip;
}

// Tab reorder inside one strip (either a group strip or #pane-tabs): indices are among that strip's document tabs.
export function reorder(strip, from, to) {
  const idx = strips.indexOf(strip);
  const entry = idx >= 0 ? viewEntry : (docks && docks.get(store.activeId));
  const items = idx >= 0 ? view[idx]?.items : (entry ? (viewEntry === entry && view[0] ? view[0].items : entry.items) : null);
  if (!items || !entry) return;
  const moved = items[from], target = items[to];
  if (!moved || !target || moved === target) return;
  entry.items.splice(entry.items.indexOf(moved), 1);
  const at = entry.items.indexOf(target);
  entry.items.splice(from < to ? at + 1 : at, 0, moved);
  entry.focus = moved.group;                   // a drag is a gesture in that group
  entry.activeId = moved.id;
  markDirty(entry, true);
  render();
}

// ── focus ────────────────────────────────────────────────────────────────────────────────────────────────
function focusGroup(entry, g) {
  if (!entry || !validGroup(entry, g) || entry.focus === g) return false;
  entry.focus = g; entry.groups[g].at = nextClock();
  paintFocus(entry);
  markDirty(entry);
  return true;
}

// A tab click focuses the tab's group. Returns true when focus moved (the caller re-renders).
export function focusTabGroup(entry, id) {
  if (!entry) return false;
  const g = id === TERMINAL_TAB ? entry.termGroup : (entry.items.find((it) => it.id === id) || {}).group;
  if (!validGroup(entry, g) || g === entry.focus) return false;
  entry.focus = g; entry.groups[g].at = nextClock();
  markDirty(entry);
  return true;
}

// The preview bridge reports a pointer inside a preview, which never reaches this document.
export function focusItemGroup(item) {
  if (grouped && viewEntry && item && viewEntry.items.includes(item)) focusGroup(viewEntry, item.group);
}

function hasVisibleIframe() {
  if (!bodyEl || !bodyEl.querySelectorAll) return false;
  for (const frame of bodyEl.querySelectorAll("iframe")) {
    let n = frame, hidden = false;
    while (n && n !== bodyEl) { if (n.hidden) { hidden = true; break; } n = n.parentNode; }
    if (!hidden) return true;
  }
  return false;
}

function checkActiveFrame() {
  const active = document.activeElement;
  if (active === lastActive) return;
  lastActive = active;
  if (grouped && active && active.tagName === "IFRAME" && bodyEl.contains(active)) onBodyGesture({ target: active });
}

function startBlurPoll() {
  if (blurPoll || !grouped || document.hidden || !hasVisibleIframe()) return;
  lastActive = null;
  blurPoll = setInterval(() => {
    if (!grouped || document.hidden || !hasVisibleIframe()) stopBlurPoll();
    else checkActiveFrame();
  }, POLL_MS);
  if (blurPoll && blurPoll.unref) blurPoll.unref();
}

function stopBlurPoll() { clearInterval(blurPoll); blurPoll = 0; lastActive = null; }

const termHasKeyboard = () => { const a = document.activeElement; return !!(termPanel && a && termPanel.contains(a)); };

function onBodyGesture(e) {
  if (!grouped || !viewEntry) return;
  let node = e.target;
  while (node && node.parentNode !== bodyEl) node = node.parentNode;
  if (!node || isGroupChrome(node)) return;
  const g = node === termPanel ? viewEntry.termGroup : (viewEntry.items.find((it) => it.node === node) || {}).group;
  if (validGroup(viewEntry, g)) focusGroup(viewEntry, g);
}

// Ctrl+Alt+\ moves the focused tab into a new group on its right (with the terminal focused, the most recent
// document beside it moves instead; at three groups, into the next group). Ctrl+Alt+. focuses the next group.
// Matched by physical key, and never with AltGr, which some layouts need to type a backslash.
function onKey(e) {
  if (!e.ctrlKey || !e.altKey || e.metaKey || e.shiftKey) return;
  if (e.code !== "Backslash" && e.code !== "Period") return;
  if (e.getModifierState && e.getModifierState("AltGraph")) return;
  const entry = docks && docks.get(store.activeId);
  if (!entry || !entry.items.length) return;
  if (e.code === "Backslash") {
    if (!canGroup()) return;
    e.preventDefault(); e.stopPropagation();
    splitFocused(entry);
  } else {
    if (!grouped || viewEntry !== entry || view.length < 2) return;
    e.preventDefault(); e.stopPropagation();
    focusNext(entry);
  }
}

export function splitFocused(entry) {
  normalize(entry);
  let id = entry.activeId;
  if (id === TERMINAL_TAB) {
    const docs = entry.items.filter((it) => it.group === entry.termGroup);
    if (!docs.length) return false;
    id = docs.reduce((a, b) => ((b.at || 0) >= (a.at || 0) ? b : a)).id;
  }
  const n = entry.groups.length;
  return n >= Math.min(MAX_GROUPS, cap) ? moveTab(entry, id, (entry.focus + 1) % n) : moveTab(entry, id, "new");
}

function focusNext(entry) {
  const d = view.findIndex((v) => v.groups.includes(entry.focus));
  const next = view[(d + 1) % view.length];
  const g = shownGroup(entry, next.groups);
  entry.focus = g; entry.groups[g].at = nextClock();
  markDirty(entry);
  render();                                    // a terminal group refits and takes the keyboard there
  if (entry.groups[g].activeId !== TERMINAL_TAB) focusBody(entry.items.find((it) => it.id === entry.groups[g].activeId));
}

function focusBody(item) {
  const node = item && item.node;
  if (!node) return;
  if (typeof node._focus === "function") { node._focus(); return; }
  // Keep focus on wrapper nodes (such as .cd-html) rather than calling frame.focus(),
  // so window-level shortcuts like Ctrl+Alt+. can always cycle back out.
  if (node.tabIndex == null || node.tabIndex < 0) node.tabIndex = -1;
  node.focus({ preventScroll: true });
}

// ── moving and merging ───────────────────────────────────────────────────────────────────────────────────
export function moveTab(entry, id, target, { before } = {}) {
  if (!entry) return false;
  normalize(entry);
  const isTerm = id === TERMINAL_TAB, item = isTerm ? null : entry.items.find((it) => it.id === id);
  if (!isTerm && !item) return false;
  // Group focus follows the keyboard: a document moved away while you type in the terminal leaves focus there.
  const keepTerminal = !isTerm && termHasKeyboard();
  let from = isTerm ? entry.termGroup : item.group;
  let to = target;
  if (target === "new") target = { newAt: from + 1 };
  if (target && typeof target === "object") {
    const at = target.newAt;
    if (!Number.isInteger(at) || at < 0 || at > entry.groups.length || entry.groups.length >= MAX_GROUPS || tabCount(entry, from) < 2) return false;
    const donor = validGroup(entry, target.splitOf) ? target.splitOf : from;   // a drag: the column dropped on
    const half = entry.groups[donor].size / 2;
    entry.groups[donor].size = half;
    insertGroup(entry, at, newGroup(null, half));
    if (from >= at) from++;
    to = at;
  } else if (!validGroup(entry, to)) return false;
  else if (to === from) {
    if (isTerm || before === undefined || !reorderItem(entry, item, before)) return false;
    const dst = entry.groups[to];
    dst.activeId = id; dst.at = dst.docAt = item.at = nextClock();
    entry.focus = to;
    markDirty(entry, true);
    render();
    return true;
  }
  if (!isTerm && before !== undefined) reorderItem(entry, item, before);
  const src = entry.groups[from];
  if (src.activeId === id) {
    // The neighbour in the group it leaves, VS Code style: the next tab, else the previous.
    const own = [...(from === entry.termGroup && !isTerm ? [TERMINAL_TAB] : []), ...entry.items.filter((it) => it.group === from).map((it) => it.id)];
    const at = isTerm ? -1 : own.indexOf(id);
    const rest = own.filter((key) => key !== id);
    src.activeId = rest[Math.min(Math.max(at, 0), rest.length - 1)] || null;
  }
  if (isTerm) entry.termGroup = to; else item.group = to;
  const dst = entry.groups[to];
  const tick = nextClock();
  dst.activeId = id; dst.at = tick; if (!isTerm) { dst.docAt = tick; item.at = tick; }
  entry.focus = keepTerminal ? entry.termGroup : to;
  normalize(entry);
  markDirty(entry, true);
  render();                                    // a moved terminal refits and takes the keyboard in its group
  if (!isTerm && !keepTerminal) focusBody(item);
  return true;
}

export function escapeTabDrag(info) { return dragCtl.escapeTabDrag(info); }
export function __crossDragForTest() { return dragCtl.stateForTest(); }

export function mergeAll(entry) {
  if (!entry || entry.groups.length < 2) return false;
  normalize(entry);
  const active = entry.activeId;
  for (const it of entry.items) it.group = 0;
  entry.groups = [newGroup(active, 1)];
  entry.termGroup = 0; entry.focus = 0;
  normalize(entry);
  markDirty(entry, true);
  render();
  return true;
}

// Menu rows for a tab: move to a new or another group, and merge. Nothing on mobile or when the pane is too
// narrow for two groups, where the rows could only promise a split that would not be shown.
const menuRowProviders = [];
export function registerTabMenuRows(provider) { if (typeof provider === "function") menuRowProviders.push(provider); }
function extraRows(entry) {
  const rows = [];
  for (const provider of menuRowProviders) { try { rows.push(...(provider(entry) || [])); } catch {} }
  return rows;
}
export function groupMenuItems(entry, id) {
  if (!entry) return [];
  if (!canGroup()) return extraRows(entry);
  normalize(entry);
  const isTerm = id === TERMINAL_TAB, item = isTerm ? null : entry.items.find((it) => it.id === id);
  if (!isTerm && !item) return extraRows(entry);
  const from = isTerm ? entry.termGroup : item.group, n = entry.groups.length;
  const rows = [{ label: "Move to new group", title: withChord("Move to new group", FIXED_CHORDS.split), disabled: n >= Math.min(MAX_GROUPS, cap) || tabCount(entry, from) < 2, onSelect: (ctl) => { ctl.close(); moveTab(entry, id, "new"); } }];
  for (let g = 0; g < n; g++) if (g !== from) rows.push({ label: "Move to group " + (g + 1), onSelect: (ctl) => { ctl.close(); moveTab(entry, id, g); } });
  if (n > 1) rows.push({ label: "Focus next group", title: withChord("Focus next group", FIXED_CHORDS.nextGroup), onSelect: (ctl) => { ctl.close(); focusNext(entry); } });
  if (n > 1) rows.push({ label: "Merge all groups", onSelect: (ctl) => { ctl.close(); mergeAll(entry); } });
  return [...rows, ...extraRows(entry)];
}

// Bring a tab forward in its group and give that group focus.
export function focusTabById(sid, id) {
  const entry = docks && docks.get(sid);
  if (!entry || !entry.items.some((it) => it.id === id)) return false;
  entry.activeId = id;
  focusTabGroup(entry, id);
  if (sid === store.activeId) render();
  return true;
}

// Called by content-dock at the end of every render: saves the layout and tells listeners (side shells take or
// release their transport slot as their tab is shown or hidden).
const renderListeners = [];
export function onAfterRender(fn) { if (typeof fn === "function") renderListeners.push(fn); }
export function afterRender(entry) {
  dragCtl.cancelIfDetached();
  dividerCtl.cancelDividerDragIfDetached();
  if (grouped && !document.hidden && typeof document.hasFocus === "function" && !document.hasFocus() && hasVisibleIframe()) {
    startBlurPoll();
  } else if (!grouped || !hasVisibleIframe()) {
    stopBlurPoll();
  }
  markDirty(entry);
  for (const fn of renderListeners) { try { fn(entry); } catch {} }
}

// ── file drops ───────────────────────────────────────────────────────────────────────────────────────────
export function dropStrips() { return grouped ? strips.slice(0, view.length) : [tabsEl]; }
export function noteDropTarget(el) { notePlacementDropTarget(el, { grouped, strips, view, viewEntry }); }
export function armDropStrips(on) {
  for (const strip of dropStrips()) {
    if (!strip) continue;
    strip.classList.toggle("drop-armed", !!on);
    if (!on) strip.classList.remove("drop-over");
  }
}
export function hitDropStrip(x, y, railEl) {
  let hit = null;
  const targets = railEl ? [railEl] : dropStrips().filter((strip) => strip && !strip.hidden);
  for (const el of targets) {
    const r = el.getBoundingClientRect();
    const on = r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    el.classList.toggle("drop-over", on);
    if (on) hit = el;
  }
  noteDropTarget(hit);
  return !!hit;
}

// ── persistence ──────────────────────────────────────────────────────────────────────────────────────────
const flush = (force) => flushDirty(force, (sid) => docks && docks.get(sid), normalize);
export function markDirty(entry, force) { markStorageDirty(entry, force, flush); }
export function snapshotLayout(entry) { snapshotStorageLayout(entry, normalize); }
export function __flushGroupsForTest() { flush(false); }
export function __blurPollActiveForTest() { return !!blurPoll; }
