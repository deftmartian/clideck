// Fork: git context for open file tabs. Which repository and branch a file-backed tab's file is in, asked of
// POST /api/files/git (src/fork/git-context.js) and shown in three quiet places, none of them in content-dock.js:
//   1. the code view's meta line (fork-code-view.js mounts a `.cv-git` span through mountGitMeta);
//   2. each file-backed tab's tooltip (set after every dock render, through fork-groups' onAfterRender + dropStrips);
//   3. a caption row in the tab's menu (a fork-groups menu row provider).
// Answers are keyed by the file's path, not the tab: opening `package.json` from another repository replaces a preview
// tab in place, and the new path is asked about on the next render. Asked again when the window comes back, when the
// page becomes visible and when the session's agent finishes a turn (it may have switched branches).
import { store } from "./store.js";
import { dockItems } from "./ui/content-dock.js";
import { onAfterRender, registerTabMenuRows, dropStrips } from "./fork-groups.js";
import { serializeGitFetch } from "./files-dock/git.js";

const MAX_FILES = 20, MAX_CACHE = 500, DELAY_MS = 120, BUSY_DELAY_MS = 450, MAX_BUSY_RETRIES = 2;
const KINDS = new Set(["repo", "worktree", "submodule"]);
const cache = new Map();          // sourcePath -> Info | null (null: not in a repository)
const metas = new Set();          // { span, item } mounted by code views
let available = true;             // false after a 404 (an engine without the route), until the next connection
let timer = null, inflight = false, again = false, busyRetries = 0, lastEntry = null;

function cacheSet(path, value) {
  cache.delete(path);
  cache.set(path, value);
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
}

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
function cleanInfo(info) {
  if (!info || typeof info !== "object" || !KINDS.has(info.kind) || typeof info.root !== "string") return null;
  return { root: text(info.root, 4096), name: text(info.name, 200), kind: info.kind, branch: text(info.branch, 200), detached: info.detached === true, of: info.of ? text(info.of, 200) : null };
}
const sig = (info) => (info ? [info.root, info.kind, info.branch, info.detached ? 1 : 0, info.of || ""].join("\0") : "-");

// "repo · branch", "repo · @1a2b3c4" (detached), "repo · branch · wt of main" (a linked worktree).
export function gitTabLabel(info) {
  if (!info) return "";
  const branch = !info.branch ? "" : info.detached ? "@" + info.branch : info.branch;
  const wt = info.kind === "worktree" ? (info.of ? "wt of " + info.of : "wt") : info.kind === "submodule" ? "submodule" : "";
  return [info.name, branch, wt].filter(Boolean).join(" · ");
}
export const gitContextFor = (sourcePath) => (sourcePath ? cache.get(sourcePath) || null : null);

// ── asking ─────────────────────────────────────────────────────────────────────────────────────────
// The file-backed tabs of the active session, most recently used first.
function openPaths() {
  const items = dockItems(store.activeId).filter((it) => it && it.sourcePath && !it.workspace);
  items.sort((a, b) => (b.at || 0) - (a.at || 0));
  const paths = [];
  for (const it of items) if (!paths.includes(it.sourcePath)) paths.push(it.sourcePath);
  for (const meta of metas) if (meta.item.sourcePath && !paths.includes(meta.item.sourcePath) && meta.item.sessionId === store.activeId) paths.push(meta.item.sourcePath);
  return paths.slice(0, MAX_FILES);
}

export function refreshGitTabs({ soon = true, delayMs } = {}) {
  if (!available) return;
  if (delayMs === undefined) busyRetries = 0;
  clearTimeout(timer);
  timer = setTimeout(run, delayMs !== undefined ? delayMs : (soon ? DELAY_MS : 0));
  timer.unref?.();
}
async function run() {
  timer = null;
  if (!available || !store.connected) return;
  if (inflight) { again = true; return; }
  const sessionId = store.activeId, files = openPaths();
  if (!sessionId || !files.length) return;
  inflight = true;
  let retryDelay;
  try {
    let response, body = null;
    try {
      response = await serializeGitFetch(sessionId, () => fetch("/api/files/git", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, files }),
      }));
      if (response.status === 404) {
        body = await response.json().catch(() => null);
        if (!body || body.error !== "unknown_session") available = false;   // an older engine: stop asking
        return;
      }
      if (!response.ok) {
        if (response.status === 503 && busyRetries < MAX_BUSY_RETRIES) { busyRetries++; retryDelay = BUSY_DELAY_MS; }
        return;
      }
      busyRetries = 0;
      body = await response.json();
    } catch { return; }
    if (!body || body.ok !== true || !body.files) return;
    let changed = false;
    for (const path of files) {
      if (!Object.prototype.hasOwnProperty.call(body.files, path)) continue;   // past the engine's ceiling: keep what was known
      const next = body.files[path] === null ? null : cleanInfo(body.files[path]);
      if (!cache.has(path) || sig(cache.get(path)) !== sig(next)) { cacheSet(path, next); changed = true; }
    }
    if (changed) paintAll();
  } finally {
    inflight = false;
    if (again) { again = false; refreshGitTabs(); }
    else if (retryDelay !== undefined) refreshGitTabs({ delayMs: retryDelay });
  }
}

// ── painting ───────────────────────────────────────────────────────────────────────────────────────
function paintMeta({ span, item }) {
  const info = gitContextFor(item.sourcePath);
  const label = gitTabLabel(info);
  if (span.textContent !== label) span.textContent = label;
  span.hidden = !label;
  span.title = info ? `${info.kind === "worktree" ? "Linked worktree" : info.kind === "submodule" ? "Submodule" : "Git repository"}: ${info.root}` : "";
}

// Each file-backed tab's tooltip: its name, then where it is in git, then its path.
function paintTitles(entry) {
  if (!entry || !entry.items) return;
  const byId = new Map(entry.items.map((it) => [it.id, it]));
  for (const strip of dropStrips()) {
    if (!strip || !strip.querySelectorAll) continue;
    for (const tab of strip.querySelectorAll(".cd-tab")) {
      const item = byId.get(tab.dataset && tab.dataset.itemId);
      if (!item || item.workspace) continue;
      const name = item.name || item.kind || "";
      const label = tab.querySelector && tab.querySelector(".cd-tab-name");
      const info = item.sourcePath ? gitContextFor(item.sourcePath) : null;
      if (!info) {
        // A preview tab replaced in place by another file (or an inline preview) drops its previous git tooltip immediately.
        if (tab._gitTitle) {
          tab._gitTitle = false;
          if (tab.title !== name) tab.title = name;
          if (label && label.title !== name) label.title = name;
        }
        continue;
      }
      const title = `${name}\n${gitTabLabel(info)}\n${item.sourcePath}`;
      tab._gitTitle = true;
      if (tab.title !== title) tab.title = title;
      if (label && label.title !== title) label.title = title;
    }
  }
}

function paintAll() {
  for (const meta of metas) paintMeta(meta);
  if (lastEntry) paintTitles(lastEntry);
}

// Called by the code view for its `.cv-git` span; returns the function that unmounts it.
export function mountGitMeta(span, item) {
  const meta = { span, item };
  metas.add(meta);
  paintMeta(meta);
  if (item.sourcePath && !cache.has(item.sourcePath)) refreshGitTabs();
  return () => { metas.delete(meta); };
}

// ── wiring ─────────────────────────────────────────────────────────────────────────────────────────
export function initGitTabs() {
  onAfterRender((entry) => {
    lastEntry = entry;
    paintTitles(entry);
    // A path not asked about yet (a new tab, or a preview replaced in place by another file): ask, coalesced.
    if (entry && entry.sid === store.activeId && entry.items.some((it) => it.sourcePath && !it.workspace && !cache.has(it.sourcePath))) refreshGitTabs();
  });
  registerTabMenuRows((entry, id) => {
    const item = entry && entry.items ? entry.items.find((it) => it.id === id) : null;
    const info = item && !item.workspace ? gitContextFor(item.sourcePath) : null;
    return info ? [{ caption: true, label: gitTabLabel(info) }] : [];
  });
  if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("focus", () => refreshGitTabs());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshGitTabs(); });
  store.on("active", () => refreshGitTabs());
  store.on("connection", (on) => { if (on) { available = true; refreshGitTabs(); } });
  // A turn that ends (any status change of the active session) may have switched branches.
  const statuses = new Map();
  store.on("session:update", (id) => {
    const session = store.sessions.get(id);
    if (!session) return;
    const was = statuses.get(id);
    statuses.set(id, session.status);
    if (was !== undefined && was !== session.status && id === store.activeId) refreshGitTabs();
  });
  store.on("session:remove", (id) => statuses.delete(id));
}

export function __gitTabsForTest() { return { cache, metas: () => metas.size, available: () => available, reset() { cache.clear(); available = true; clearTimeout(timer); timer = null; inflight = false; again = false; busyRetries = 0; } }; }
