// Tab placement rules, per-browser preview placement setting, and strip file-drop targets.
import { h } from "../util.js";
import { TERMINAL_TAB, TERMINAL_KEY, MAX_GROUPS, newGroup, validGroup, insertGroup, groupBesideTerminal, shownGroup } from "./model.js";
import { restoring } from "./storage.js";

const PLACEMENT_KEY = "clideck.previewPlacement";
export const PLACEMENTS = [
  ["agent", "When the agent asks"],
  ["beside", "Beside the terminal"],
  ["tab", "As a tab over the terminal"],
];

const DROP_MS = 60000;                         // how long a strip drop waits for its own files to come back
const MAX_DROP_TARGETS = 8;

let dropping = null;
const dropTargets = [];                        // queue of { sid, group, names, until }

export function previewPlacement() {
  try {
    const value = localStorage.getItem(PLACEMENT_KEY);
    return PLACEMENTS.some(([id]) => id === value) ? value : "agent";
  } catch { return "agent"; }
}

export function setPreviewPlacement(value) {
  if (!PLACEMENTS.some(([id]) => id === value)) return false;
  try {
    if (value === "agent") localStorage.removeItem(PLACEMENT_KEY);
    else localStorage.setItem(PLACEMENT_KEY, value);
    return true;
  } catch { return false; }
}

// The Settings row (Behavior), built with Settings' own classes.
export function placementSettingRow() {
  const row = h("div", "set-row"), label = h("div", "set-row-lbl");
  label.append(
    h("div", "set-row-t", "Agent previews"),
    h("div", "set-row-s", "Where a document an agent shows opens, on this browser. Agents ask for a split with --split."),
  );
  const wrap = h("div", "set-sel-wrap"), select = h("select", "set-select");
  select.setAttribute("aria-label", "Agent previews");
  for (const [value, text] of PLACEMENTS) {
    const option = h("option"); option.value = value; option.textContent = text; select.append(option);
  }
  select.value = previewPlacement();
  select.addEventListener("change", () => { if (!setPreviewPlacement(select.value)) select.value = previewPlacement(); });
  wrap.append(select); row.append(label, wrap);
  return row;
}

export function recordWindowDrop(e) {
  if (e && e.target && typeof e.target.closest === "function" && e.target.closest(".side-term")) {
    dropping = null;
    return;
  }
  const files = e && e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
  dropping = { names: files.map((file) => String(file.name || "")), at: Date.now() };
}

function pruneDropTargets(now) {
  for (let i = dropTargets.length - 1; i >= 0; i--) {
    if (now >= dropTargets[i].until || !dropTargets[i].names.length) dropTargets.splice(i, 1);
  }
}

export function noteDropTarget(el, { grouped, strips, view, viewEntry }) {
  const drop = dropping && Date.now() - dropping.at < 1000 ? dropping : null;
  if (!drop) return;
  dropping = null;
  const d = grouped ? strips.indexOf(el) : -1;
  if (d < 0 || !viewEntry || !view[d] || !drop.names.length) return;
  const now = Date.now();
  pruneDropTargets(now);
  dropTargets.push({
    sid: viewEntry.sid,
    group: shownGroup(viewEntry, view[d].groups),
    names: drop.names.slice(),
    until: now + DROP_MS,
  });
  if (dropTargets.length > MAX_DROP_TARGETS) dropTargets.shift();
}

function consumeDropTarget(entry, item) {
  const now = Date.now();
  pruneDropTargets(now);
  for (let i = 0; i < dropTargets.length; i++) {
    const target = dropTargets[i];
    if (target.sid !== entry.sid) continue;
    const idx = target.names.indexOf(item.name);
    if (idx < 0) continue;
    target.names.splice(idx, 1);
    if (!target.names.length) dropTargets.splice(i, 1);
    return validGroup(entry, target.group) ? target.group : -1;
  }
  return -1;
}

// A live agent show that asks for a group beside the terminal, on a pane that can show two, unless this browser
// chose tabs. `split` comes from /show, or (a workspace tab: `clideck changes --split`) from the tab's own options;
// the "beside" setting applies to agent shows only. A workspace tab is asked only while it has no group yet: one the
// user already placed stays where they put it. Only CliDeck's own workspaces (`$core/`) may ask: a plugin's
// workspace goes where the user's workspaces go.
function splitRequested(item, replay, ev, cap) {
  if (replay || cap < 2) return false;
  if (item.workspace && (item.pluginId !== "$core" || item.options?.split !== true)) return false;
  const mode = previewPlacement();
  if (mode === "tab") return false;
  if (item.workspace) return true;
  return (!!ev && ev.split === true) || (item.reportErrors === true && mode === "beside");
}

// The live group that stands for saved group `s`, created in saved order if it is missing.
function slotGroup(entry, s) {
  const found = entry.groups.findIndex((g) => g.slot === s);
  if (found >= 0) return found;
  if (entry.groups.length >= MAX_GROUPS) return -1;
  let at = entry.groups.findIndex((g) => g.slot !== undefined && g.slot > s);
  if (at < 0) at = entry.groups.length;
  const group = newGroup(null, entry.saved.sizes[s]);
  group.slot = s;
  insertGroup(entry, at, group);
  return at;
}

// One group: that group. A file just dropped on a strip: that strip's group. A workspace the user opened: the
// focused group. Anything else: beside the terminal — the other group that most recently showed a document,
// else the nearest one.
function ruleGroup(entry, item, replay, ev, cap) {
  const n = entry.groups.length;
  if (n > 1 && !replay && !item.workspace && item.reportErrors !== true) {
    const droppedGroup = consumeDropTarget(entry, item);
    if (droppedGroup >= 0) return droppedGroup;
  }
  const agentShow = !replay && !item.workspace && item.reportErrors === true;
  const mode = agentShow ? previewPlacement() : "agent";
  if (agentShow && mode === "tab") return entry.termGroup;
  const besideShell = item.workspace && item.workspaceDef && item.workspaceDef.beside === true;
  if (n === 1) {
    return splitRequested(item, replay, ev, cap) || (besideShell && !item.options?.background && cap >= 2)
      ? groupBesideTerminal(entry)
      : 0;
  }
  if (item.workspace && !besideShell && !splitRequested(item, replay, ev, cap)) return validGroup(entry, entry.focus) ? entry.focus : 0;
  let best = -1;
  entry.groups.forEach((g, i) => {
    if (i !== entry.termGroup && g.docAt > 0 && (best < 0 || g.docAt > entry.groups[best].docAt)) best = i;
  });
  if (best >= 0) return best;
  return entry.termGroup + 1 < n ? entry.termGroup + 1 : entry.termGroup - 1;
}

export function placeItem(entry, item, replay, ev, cap) {
  const saved = restoring(entry) ? entry.saved : null;
  const s = saved ? saved.groups.findIndex((g) => g.tabs.includes(item.id)) : -1;
  const g = s >= 0 ? slotGroup(entry, s) : -1;
  if (g >= 0) {
    item.group = g;
    // Sizes are renormalised over the groups present, so re-read every restored group's saved share each time.
    for (const group of entry.groups) if (group.slot !== undefined && saved.sizes[group.slot] > 0) group.size = saved.sizes[group.slot];
    // Strip order comes back too: the tab goes before the first tab saved after it in the same group.
    const later = saved.groups[s].tabs.slice(saved.groups[s].tabs.indexOf(item.id) + 1);
    const next = entry.items.find((it) => it !== item && it.group === g && later.includes(it.id));
    if (next && entry.items.includes(item)) {
      entry.items.splice(entry.items.indexOf(item), 1);
      entry.items.splice(entry.items.indexOf(next), 0, item);
    }
    const wasActive = saved.groups[s].active === item.id;
    if (wasActive) {
      entry.groups[g].activeId = item.id;
      if (saved.focus === s) entry.focus = g;
    }
    if (entry.items.length && saved.groups.every((sg) => sg.tabs.every((key) => key === TERMINAL_KEY || entry.items.some((it) => it.id === key)))) {
      entry.restoreUntil = 0;
    }
    return !replay;
  }
  item.group = ruleGroup(entry, item, replay, ev, cap);
  return true;
}

// content-dock asks before activating a newly arrived tab. A replayed tab that has a saved place goes back to
// it WITHOUT changing active tabs or focus, unless it was that group's active tab. Returns whether to activate.
export function placeTab(entry, item, ev, cap) {
  const replay = !!(ev && ev.replay === true);
  if (validGroup(entry, item.group)) {
    // Replaced in place: it keeps its group — unless the agent now asks for it beside the terminal. A workspace tab
    // that is already placed always keeps its group.
    if (!item.workspace && entry.groups.length === 1 && splitRequested(item, replay, ev, cap)) {
      const term = entry.groups[entry.termGroup];
      if (term.activeId === item.id || term.activeId === ev.replaces) term.activeId = TERMINAL_TAB;
      item.group = groupBesideTerminal(entry);
    }
    return true;
  }
  return placeItem(entry, item, replay, ev, cap);
}
