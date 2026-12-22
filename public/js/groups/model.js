// Pure tab-group model helpers shared across the fork-groups modules.
export const TERMINAL_TAB = "__terminal__";     // must match content-dock's pseudo-tab id
export const TERMINAL_KEY = "terminal";         // the terminal's key in a saved layout
export const MAX_GROUPS = 3;
export const MIN_GROUP_PX = 320;                // a group narrower than this is merged for display
export const DIVIDER_PX = 5;
export const MIN_DRAG_PX = 200;                 // a divider cannot squeeze a group below this

let clock = 0;
export const nextClock = () => ++clock;
export const round = (x) => Math.round(x * 10000) / 10000;

export function newGroup(activeId, size) {
  return { activeId, size, at: 0, docAt: 0, slot: undefined };
}

export const validGroup = (entry, g) => Number.isInteger(g) && g >= 0 && g < entry.groups.length;
export const tabCount = (entry, g) => entry.items.filter((it) => it.group === g).length + (entry.termGroup === g ? 1 : 0);

export const attached = (el) => !!el && el.isConnected !== false && !!el.parentNode
  && (!el.parentNode.contains || el.parentNode.contains(el));

export function mergedTogether(entry, a, b, cap) {
  const n = entry.groups.length;
  return cap < n && a >= cap - 1 && b >= cap - 1 && a !== b;
}

// Which underlying group a displayed column currently shows: the focused group if it belongs to this
// column, else the group in this column with the most recent activity timestamp.
export function shownGroup(entry, groups) {
  if (groups.includes(entry.focus)) return entry.focus;
  let best = groups[0];
  for (const g of groups) if (entry.groups[g].at > entry.groups[best].at) best = g;
  return best;
}

export function shownActive(entry, groups) {
  return entry.groups[shownGroup(entry, groups)].activeId;
}

export function displayGroups(entry, cap) {
  const n = entry.groups.length, shown = Math.min(n, cap), out = [];
  for (let d = 0; d < shown; d++) {
    const groups = d < shown - 1 ? [d] : entry.groups.map((_, i) => i).slice(d);
    out.push({
      groups,
      term: groups.includes(entry.termGroup),
      items: entry.items.filter((it) => groups.includes(it.group)),
      activeId: shownActive(entry, groups),
    });
  }
  return out;
}

export function removeGroup(entry, g) {
  const [gone] = entry.groups.splice(g, 1);
  const heir = entry.groups[Math.max(0, g - 1)];    // the neighbour takes the width; other groups keep theirs
  if (heir && gone) heir.size = (heir.size || 0) + (gone.size || 0);
  for (const it of entry.items) if (it.group > g) it.group--;
  if (entry.termGroup > g) entry.termGroup--;
  if (entry.focus === g) entry.focus = Math.max(0, g - 1);
  else if (entry.focus > g) entry.focus--;
}

export function insertGroup(entry, at, group) {
  entry.groups.splice(at, 0, group);
  for (const it of entry.items) if (Number.isInteger(it.group) && it.group >= at) it.group++;
  if (entry.termGroup >= at) entry.termGroup++;
  if (entry.focus >= at) entry.focus++;
}

export function groupBesideTerminal(entry) {
  const term = entry.groups[entry.termGroup], at = entry.termGroup + 1, half = term.size / 2;
  term.size = half;
  insertGroup(entry, at, newGroup(null, half));
  return at;
}

// Every group has a tab; an empty group is removed and later groups shift down. The terminal's group always
// exists. Each active id names a tab of its own group; sizes are fractions summing to 1.
export function normalize(entry, placeFn) {
  if (!entry.groups.length) entry.groups.push(newGroup(null, 1));
  if (!validGroup(entry, entry.termGroup)) entry.termGroup = 0;
  for (const item of entry.items) {
    if (!validGroup(entry, item.group)) {
      if (placeFn) placeFn(entry, item, false);
      else item.group = 0;
    }
  }
  for (let g = entry.groups.length - 1; g >= 0; g--) {
    if (g !== entry.termGroup && !entry.items.some((it) => it.group === g)) removeGroup(entry, g);
  }
  while (entry.groups.length > MAX_GROUPS) {
    const last = entry.groups.length - 1;
    for (const it of entry.items) if (it.group === last) it.group = last - 1;
    if (entry.termGroup === last) entry.termGroup = last - 1;
    removeGroup(entry, last);
  }
  entry.groups.forEach((g, i) => {
    const ok = g.activeId === TERMINAL_TAB ? i === entry.termGroup : entry.items.some((it) => it.id === g.activeId && it.group === i);
    if (ok) return;
    const own = entry.items.filter((it) => it.group === i);
    g.activeId = own.length ? own[own.length - 1].id : TERMINAL_TAB;
  });
  if (!validGroup(entry, entry.focus)) entry.focus = entry.termGroup;
  const n = entry.groups.length;
  for (const g of entry.groups) if (!(g.size > 0)) g.size = 1 / n;
  const total = entry.groups.reduce((sum, g) => sum + g.size, 0);
  for (const g of entry.groups) g.size = g.size / total;
}

// Moves a document within entry.items: ahead of `before`, or last when `before` is null. False when nothing moves.
export function reorderItem(entry, item, before) {
  if (before === item.id) return false;
  const target = before == null ? null : entry.items.find((it) => it.id === before);
  if (before != null && !target) return false;
  const from = entry.items.indexOf(item);
  const next = entry.items.filter((it) => it !== item);
  const at = target ? next.indexOf(target) : next.length;
  next.splice(at, 0, item);
  if (next.indexOf(item) === from) return false;
  entry.items.splice(0, entry.items.length, ...next);
  return true;
}

// The closed tab's group activates its neighbour (the next tab, else the previous), never another group's.
export function activateNeighbour(entry, gone, index) {
  const g = entry.groups[gone.group];
  if (!g || g.activeId !== gone.id) return;
  const same = (it) => it.group === gone.group;
  const next = entry.items.slice(index).find(same) || entry.items.slice(0, index).reverse().find(same);
  if (next) g.activeId = next.id;
  else g.activeId = gone.group === entry.termGroup ? TERMINAL_TAB : null;
}

export function terminalFocused(entry) {
  return !entry || !entry.items.length || entry.focus === entry.termGroup;
}

export function isGroupChrome(node) {
  const c = node && node.classList;
  return !!c && (c.contains("cd-group-strip") || c.contains("cd-group-divider") || c.contains("cd-group-ghost") || c.contains("cd-group-drop"));
}
