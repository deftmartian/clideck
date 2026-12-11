// Fork: git context for the Files dock. After each refresh the dock asks POST /api/files/git (src/fork/git-context.js)
// which of the shown folders are repository roots, and which repository holds the folder shown at the top. Nothing
// here touches a folder's listing or its `signature()`: the answers live beside it, in `state.git` (folder path ->
// Info) and `state.gitSelf` (the repository holding the root folder, or null).
//
// Info: { root, name, kind: 'repo' | 'worktree' | 'submodule', branch, detached, of }. `branch` is a short commit id
// when `detached`, '' when unreadable. `of` names a linked worktree's main repository.
//
// Answers never flap: a partial answer (the engine's ceiling was reached) or a folder left out of one only adds and
// updates entries; only a complete answer for a folder removes the entries of its children it no longer names.
import { el } from "../ui/files.js";
import { parentOf } from "./icons.js";

const MAX_DIRS = 40, BUSY_RETRY_MS = 350;
const KINDS = new Set(["repo", "worktree", "submodule"]);
const fetchTails = new Map();   // sessionId -> Promise; keeps Files dock and open-tab probes from colliding on the server's per-session lock
let available = true;   // false after a 404 (an engine without the route), until the next connection

export function gitAvailable() { return available; }
export function resetGitAvailability() { available = true; }
export function serializeGitFetch(sessionId, fn) {
  const prev = fetchTails.get(sessionId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fetchTails.set(sessionId, next);
  // Two-branch .then avoids creating a detached rejecting promise when `fn` rejects (e.g. offline/restart).
  const done = () => { if (fetchTails.get(sessionId) === next) fetchTails.delete(sessionId); };
  next.then(done, done);
  return next;
}

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
function cleanInfo(info) {
  if (!info || typeof info !== "object" || !KINDS.has(info.kind) || typeof info.root !== "string") return null;
  return { root: text(info.root, 4096), name: text(info.name, 200), kind: info.kind, branch: text(info.branch, 200), detached: info.detached === true, of: info.of ? text(info.of, 200) : null };
}
const infoSig = (info) => (info ? `${info.root}\0${info.kind}\0${info.branch}\0${info.detached ? 1 : 0}\0${info.of || ""}` : "-");
const mapSig = (map) => [...map].map(([key, info]) => key + "\0" + infoSig(info)).sort().join("\n");

// The folders to ask about: the root, then open folders nearest the top of the view first (the cap is 40).
// Sends each expanded folder's resolved `dir.base` (from `list`) so symlinked folders match both `tree.js` child
// row keys and `/proc/self/mountinfo` mount-point entries on the server.
export function gitDirs(state, rootBase, firstIndex = 0) {
  const open = (state.list || []).filter((row) => row.open);
  open.sort((a, b) => Math.abs(a.i - firstIndex) - Math.abs(b.i - firstIndex) || a.i - b.i);
  const dirs = [rootBase];
  for (const row of open) {
    if (dirs.length >= MAX_DIRS) break;
    const real = state.dirs?.get(row.path)?.base || row.path;
    if (!dirs.includes(real)) dirs.push(real);
  }
  return dirs;
}

// Folds one answer into the state. Returns true when anything shown would change.
export function mergeGit(state, answer, asked, rootBase) {
  const before = mapSig(state.git || new Map()) + "|" + infoSig(state.gitSelf);
  const next = new Map(state.git || []);
  const dirs = (answer && answer.dirs) || {};
  // Removals first, so a folder answered later in the same reply (its own `self`) can put an entry back.
  if (!answer.partial) {
    for (const dir of asked) {
      const got = dirs[dir];
      if (!got || !got.children) continue;
      for (const key of [...next.keys()]) if (parentOf(key) === dir && !Object.prototype.hasOwnProperty.call(got.children, key)) next.delete(key);
    }
  }
  let gitSelf = state.gitSelf;
  for (const dir of asked) {
    const got = dirs[dir];
    if (!got) continue;
    const self = got.self === null ? null : cleanInfo(got.self);
    if (dir === rootBase && got.self !== undefined) gitSelf = self;
    if (self && self.root === dir && dir !== rootBase) next.set(dir, self);
    for (const [path, info] of Object.entries(got.children || {})) { const clean = cleanInfo(info); if (clean && clean.root === path) next.set(path, clean); }
  }
  state.git = next; state.gitSelf = gitSelf;
  return mapSig(next) + "|" + infoSig(state.gitSelf) !== before;
}

// Asks the engine once for `state` (a call while one runs is coalesced into one more afterwards). `changed()` is
// called when the answer changed what is shown. Never throws.
export async function syncGit(state, { rootBase, firstIndex = 0, isLive, changed, isRetry = false }) {
  if (!available) return;
  if (!isRetry) state.gitBusyRetried = false;
  if (state.gitInflight) { state.gitAgain = true; return; }
  state.gitInflight = true;
  try {
    do {
      state.gitAgain = false;
      const root = rootBase(state);
      const idx = typeof firstIndex === "function" ? firstIndex() : firstIndex;
      const asked = gitDirs(state, root, idx);
      let response, body;
      try {
        response = await serializeGitFetch(state.sid, () => fetch("/api/files/git", {
          method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: state.sid, dirs: asked }),
        }));
        if (response.status === 404) {
          // An older engine has no such route; an unknown session is a 404 with a JSON body and is not that.
          body = await response.json().catch(() => null);
          if (!body || body.error !== "unknown_session") available = false;
          return;
        }
        if (!response.ok) {
          // A tab context request may have held the session slot for a moment; retry once after a short pause.
          if (response.status === 503 && !state.gitBusyRetried) {
            state.gitBusyRetried = true;
            const retryTimer = setTimeout(() => { if (isLive(state) && available) void syncGit(state, { rootBase, firstIndex, isLive, changed, isRetry: true }); }, BUSY_RETRY_MS);
            retryTimer.unref?.();
          }
          return;
        }
        state.gitBusyRetried = false;
        body = await response.json();
      } catch { return; }
      if (!isLive(state) || !body || body.ok !== true) return;
      if (rootBase(state) !== root) { state.gitAgain = true; continue; }   // the folder changed meanwhile
      if (mergeGit(state, body, asked, root)) changed(state);
    } while (state.gitAgain && available);
  } finally { state.gitInflight = false; }
}

// The repository that holds `row` (a repository root folder in the tree, the nearest above it, else the one holding
// the root folder). O(depth).
export function contextFor(state, row) {
  const git = state.git;
  for (let path = row ? row.path : null; path; path = state.rows.get(path)?.up || null) {
    const info = git && git.get(path);
    if (info) return info;
  }
  return state.gitSelf || null;
}

// The first row on screen (a note line counts as the row above it).
export function firstVisibleRow(state, scrollTop, height) {
  const items = state.items || [];
  if (!items.length) return null;
  const at = Math.max(0, Math.min(items.length - 1, Math.floor((scrollTop || 0) / height)));
  for (let i = at; i >= 0; i--) if (items[i].path) return items[i];
  for (let i = at + 1; i < items.length; i++) if (items[i].path) return items[i];
  return null;
}

// True while the root itself is in a repo OR any known repo exists anywhere in the currently expanded tree
// (`state.rows` holds every row of expanded folders, not only the virtual window, so scrolling keeps the strip's
// 22 px height reserved while collapsing a folder or rerooting away hides a stale blank strip).
export function knowsAnyRepo(state) {
  if (!state) return false;
  if (state.gitSelf) return true;
  if (!state.git || !state.git.size) return false;
  if (!state.rows || !state.rows.size) return true;
  for (const path of state.git.keys()) if (state.rows.has(path)) return true;
  return false;
}

// "main", "@1a2b3c4" (detached), or "" (unreadable).
export const branchLabel = (info) => (!info || !info.branch ? "" : info.detached ? "@" + info.branch : info.branch);
export const worktreeLabel = (info) => (info && info.kind === "worktree" ? (info.of ? "wt of " + info.of : "wt") : "");
export function describeGit(info) {
  if (!info) return "";
  const what = info.kind === "worktree" ? "Linked worktree" + (info.of ? " of " + info.of : "") : info.kind === "submodule" ? "Submodule" : "Git repository";
  const branch = !info.branch ? "branch unknown" : info.detached ? "detached at " + info.branch : "branch " + info.branch;
  return `${what} · ${branch}\n${info.root}`;
}

// ── the sticky strip ───────────────────────────────────────────────────────────────────────────────
export function createGitStrip(onActivate) {
  const node = el("button", undefined, "fdock-git-strip");
  node.type = "button"; node.hidden = true;
  const repo = el("span", undefined, "fdock-gs-repo"), sep = el("span", "·", "fdock-gs-sep");
  const branch = el("span", undefined, "fdock-gs-branch"), wt = el("span", undefined, "fdock-gs-wt");
  node.append(repo, sep, branch, wt);
  node.addEventListener("click", () => { if (node._info && node.getAttribute("aria-disabled") !== "true") onActivate(node._info); });
  Object.assign(node, { _repo: repo, _sep: sep, _branch: branch, _wt: wt, _sig: null, _info: null });
  return node;
}

// Paints the strip for `info` (null: a quiet, blank strip of the same height). `shown` false hides it entirely.
export function paintGitStrip(node, { shown, info, canReveal }) {
  const sig = shown ? infoSig(info) + (canReveal ? "+" : "") : "hidden";
  if (node._sig === sig) return;
  node._sig = sig; node._info = info || null;
  node.hidden = !shown;
  if (!shown) return;
  node.classList.toggle("is-blank", !info);
  node._repo.textContent = info ? info.name : "";
  node._sep.hidden = !info || !branchLabel(info);
  node._branch.textContent = branchLabel(info);
  node._wt.textContent = worktreeLabel(info);
  node._wt.hidden = !worktreeLabel(info);
  node.title = info ? describeGit(info) + (canReveal ? "\nClick to show it in the tree." : "") : "Not inside a Git repository";
  node.setAttribute("aria-label", info ? `${info.name}, ${branchLabel(info) || "branch unknown"}${worktreeLabel(info) ? ", " + worktreeLabel(info) : ""}` : "Not inside a Git repository");
  node.setAttribute("aria-disabled", String(!info || !canReveal));
}
