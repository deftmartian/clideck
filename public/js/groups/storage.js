// Per-browser, per-session tab-group layout persistence in localStorage.
import { TERMINAL_TAB, TERMINAL_KEY, MAX_GROUPS, round } from "./model.js";

export const STORAGE = "clideck.groups.v1:";
export const RESTORE_MS = 10000;               // how long replayed tabs may still claim their saved place
export const SAVE_MS = 250;

const dirty = new Map();                       // sessionId -> forced
let saveTimer = 0, saveDue = 0;

const restorers = new Map();                   // key prefix -> (sessionId, key) => void

export const restoring = (entry) => !!entry.saved && Date.now() < entry.restoreUntil;

export function loadLayout(sid) {
  let data;
  try { data = JSON.parse(localStorage.getItem(STORAGE + sid) || "null"); } catch { return null; }
  if (!data || !Array.isArray(data.groups)) return null;
  const n = data.groups.length;
  if (n < 2 || n > MAX_GROUPS || !Number.isInteger(data.term) || data.term < 0 || data.term >= n) return null;
  if (!data.groups.every((g) => g && Array.isArray(g.tabs) && g.tabs.every((key) => typeof key === "string"))) return null;
  return {
    dir: data.dir === "column" ? "column" : "row",
    term: data.term,
    focus: Number.isInteger(data.focus) && data.focus >= 0 && data.focus < n ? data.focus : data.term,
    sizes: data.groups.map((_, i) => { const s = Number(data.sizes && data.sizes[i]); return s > 0 && s <= 1 ? s : 1 / n; }),
    groups: data.groups.map((g) => ({ active: typeof g.active === "string" ? g.active : "", tabs: g.tabs.slice(0, 500) })),
  };
}

// A new entry for a session with a saved layout starts as its terminal's group; replayed tabs rebuild the rest.
export function hydrateEntry(entry, saved) {
  if (!saved) return;
  entry.saved = saved;
  entry.restoreUntil = Date.now() + RESTORE_MS;
  entry.dir = saved.dir;
  const g = entry.groups[0];
  g.slot = saved.term;
  g.size = saved.sizes[saved.term];
  if (saved.groups[saved.term].active === TERMINAL_KEY) g.activeId = TERMINAL_TAB;
}

export function serializeEntry(entry, normalizeFn) {
  normalizeFn(entry);
  if (entry.groups.length < 2) return null;
  return {
    dir: entry.dir,
    sizes: entry.groups.map((g) => round(g.size)),
    term: entry.termGroup,
    focus: entry.focus,
    groups: entry.groups.map((g, i) => ({
      active: g.activeId === TERMINAL_TAB ? TERMINAL_KEY : g.activeId,
      tabs: [...(i === entry.termGroup ? [TERMINAL_KEY] : []), ...entry.items.filter((it) => it.group === i).map((it) => it.id)],
    })),
  };
}

export function writeEntry(entry, normalizeFn) {
  const data = serializeEntry(entry, normalizeFn);
  try {
    if (data) localStorage.setItem(STORAGE + entry.sid, JSON.stringify(data));
    else localStorage.removeItem(STORAGE + entry.sid);
  } catch {}
  entry.saved = data;
  entry.restoreUntil = 0;
  entry.groups.forEach((g, i) => { g.slot = data ? i : undefined; });
}

export function markDirty(entry, force, flushFn) {
  if (!entry || !entry.sid || (entry.groups.length < 2 && !entry.saved)) return;
  dirty.set(entry.sid, !!dirty.get(entry.sid) || !!force);
  if (saveTimer && saveDue <= Date.now() + SAVE_MS) return;
  clearTimeout(saveTimer);                     // a pending restore-window retry must not delay this save
  saveDue = Date.now() + SAVE_MS;
  saveTimer = setTimeout(() => flushFn(false), SAVE_MS);
}

export function flushDirty(force, getEntry, normalizeFn) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  let retry = 0;
  for (const [sid, forced] of [...dirty]) {
    dirty.delete(sid);
    const entry = getEntry(sid);
    if (!entry) continue;
    // While replayed tabs are still coming back, wait for the window to close rather than dropping the save.
    if (!forced && !force && restoring(entry)) {
      dirty.set(sid, false);
      retry = Math.max(retry, entry.restoreUntil - Date.now());
      continue;
    }
    writeEntry(entry, normalizeFn);
  }
  if (retry > 0) {
    saveDue = Date.now() + retry + 50;
    saveTimer = setTimeout(() => flushDirty(false, getEntry, normalizeFn), retry + 50);
    if (saveTimer.unref) saveTimer.unref();
  }
}

// On reconnect documents are released and replayed. Write the layout first and remember it, so each replayed
// tab returns to its group without changing active tabs or focus.
export function snapshotLayout(entry, normalizeFn) {
  if (!entry || !entry.sid) return;
  if (restoring(entry)) { entry.restoreUntil = Date.now() + RESTORE_MS; return; }   // still restoring: keep that
  if (entry.groups.length < 2 && !entry.saved) return;
  dirty.delete(entry.sid);
  writeEntry(entry, normalizeFn);
  if (entry.saved) entry.restoreUntil = Date.now() + RESTORE_MS;
}

export function forgetLayout(sid) {
  dirty.delete(sid);
  try { localStorage.removeItem(STORAGE + sid); } catch {}
}

function storageKeys() {
  try {
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (typeof k === "string") out.push(k);
      }
      return out;
    }
    if (localStorage && typeof localStorage._s === "object" && localStorage._s) {
      return Object.keys(localStorage._s);
    }
  } catch {}
  return [];
}

// Remove stored layouts for sessions no longer in the engine's inventory.
export function sweepOrphanLayouts(liveIds, docks) {
  if (!liveIds) return 0;
  let removed = 0;
  for (const key of storageKeys()) {
    if (!key.startsWith(STORAGE)) continue;
    const sid = key.slice(STORAGE.length);
    if (!sid || liveIds.has(sid) || (docks && docks.has(sid))) continue;
    dirty.delete(sid);
    try { localStorage.removeItem(key); removed++; } catch {}
  }
  return removed;
}

// Client-built tabs that a saved layout lists come back on load: each kind registers how to reopen itself in
// the background (Files; side shells come back from the engine instead). Placement then uses the saved key.
export function registerRestorer(prefix, fn) { if (typeof fn === "function") restorers.set(prefix, fn); }
export function hasRestorers() { return restorers.size > 0; }
export function restoreTabs(sid) {
  const saved = loadLayout(sid);
  if (!saved) return;
  for (const group of saved.groups) for (const key of group.tabs) {
    for (const [prefix, fn] of restorers) if (key.startsWith(prefix)) { try { fn(sid, key); } catch {} }
  }
}
