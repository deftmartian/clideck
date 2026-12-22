'use strict';
// Fork: git branch / worktree context for the browser. POST /api/files/git (dispatched from src/fork/http-routes.js)
// answers, for folders shown in the Files dock and files open in tabs, which repository holds them and what is
// checked out there: { root, name, kind, branch, detached, of }.
//
// Pure filesystem, no git: the same `.git` classification and HEAD read as the Changes view's repository discovery
// (src/fork/repo-discovery.js), for display only. Hang isolation, the reason this is its own route:
//   - one fs call at a time (never Promise.all), each raced against one overall ceiling (default 250 ms) through the
//     shared bounded() of src/fork/tree-walk.js; past it the answer is what was collected, with `partial: true`;
//   - /proc/self/mountinfo is read once per request; the climb to an enclosing repository stops at the path's own
//     mount root (git's default of not crossing filesystems), and child folders that are mount points, symlinks or
//     names in SKIP are never probed;
//   - a `.git` file whose `gitdir:` points onto another mount is reported by kind with an empty branch: its HEAD is
//     never opened (a dead NFS mount behind a worktree pointer must not cost a thread);
//   - one run per session at a time: a second request meanwhile is answered 503 busy, and the session stays busy
//     until a call abandoned at the ceiling has really come back, so a hung mount holds at most one libuv thread per
//     session however often the browser asks.
const { promises: fsp } = require('fs');
const { basename, dirname, join, resolve, isAbsolute } = require('path');
const { readMountPoints, mountOf, bounded, TIMED_OUT, ABORTED } = require('./tree-walk');
const discovery = require('./repo-discovery');
const { requireLocal } = require('./request-guard');

const DEFAULTS = Object.freeze({ budgetMs: 250, maxChildren: 200, maxAncestors: 64 });
const LIMITS = Object.freeze({ bytes: 32 * 1024, dirs: 40, files: 20, path: 4096 });
const KEYS = new Set(['sessionId', 'dirs', 'files']);
const STOP = Symbol('stop');

// One request's budget and caches. `call` runs one fs promise against the ceiling; a late or aborted call ends the
// run (STOP) and is remembered in `pending` so the caller can wait for it before freeing the session.
function createRun(options = {}) {
  const now = options.now || Date.now;
  const run = {
    mounts: options.mountPoints || readMountPoints(),
    deadline: now() + (options.budgetMs ?? DEFAULTS.budgetMs),
    maxChildren: options.maxChildren ?? DEFAULTS.maxChildren,
    maxAncestors: options.maxAncestors ?? DEFAULTS.maxAncestors,
    signal: options.signal || null,
    classify: options.classify || discovery.classify,
    readBranch: options.readBranch || discovery.readBranch,
    readdir: options.readdir || ((dir) => fsp.readdir(dir, { withFileTypes: true })),
    partial: false,
    pending: null,          // the last call, settled or not
    seen: new Map(),        // dir -> Info | null (enclosing answers)
    kinds: new Map(),       // dir -> classify() answer
  };
  run.call = async (start) => {
    if (run.partial) throw STOP;
    if (run.signal?.aborted || now() >= run.deadline) { run.partial = true; throw STOP; }
    const promise = Promise.resolve().then(start);
    run.pending = promise.then(() => {}, () => {});
    const value = await bounded(promise, run.deadline - now(), run.signal);
    if (value === TIMED_OUT || value === ABORTED) { run.partial = true; throw STOP; }
    return value;
  };
  return run;
}

// The main repository's name for a linked worktree, from its git dir alone: `<main>/.git/worktrees/<id>`, or a bare
// `<main>.git/worktrees/<id>`. Lexical: nothing is read.
function worktreeOf(gitDir) {
  const text = String(gitDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const nested = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(text);
  if (nested && nested[1]) return basename(nested[1]);
  const bare = /^(.*)\/worktrees\/[^/]+$/.exec(text);
  if (bare && bare[1]) return basename(bare[1]).replace(/\.git$/, '') || null;
  return null;
}

// readBranch() answers for a person reading a list ("detached at 1a2b3c4"); here the short id and a flag.
// A reftable repository's HEAD is the stub `ref: refs/heads/.invalid`: no branch to show.
function splitBranch(text) {
  const detached = /^detached at ([0-9a-f]{7})$/.exec(text || '');
  if (detached) return { branch: detached[1], detached: true };
  if (!text || text === '.invalid') return { branch: '', detached: false };
  return { branch: text, detached: false };
}

async function describe(run, dir, info) {
  const kind = info.kind;
  const base = { root: dir, name: basename(dir) || dir, kind, branch: '', detached: false, of: kind === 'worktree' ? worktreeOf(info.gitDir) : null };
  // HEAD lives in the git dir. A `.git` file can point anywhere; when that is another mount, it is not opened.
  if (run.mounts.size && mountOf(info.gitDir, run.mounts) !== mountOf(dir, run.mounts)) return base;
  return { ...base, ...splitBranch(await run.call(() => run.readBranch(info.gitDir))) };
}

async function classifyIn(run, dir) {
  if (run.kinds.has(dir)) return run.kinds.get(dir);
  const info = await run.call(() => run.classify(dir)).catch((error) => { if (error === STOP) throw error; return null; });
  run.kinds.set(dir, info);
  return info;
}

// The repository holding `path` (itself or its nearest ancestor with a `.git` entry), or null. The climb stops after
// the root of the mount `path` is on, and after maxAncestors folders.
async function enclosingIn(run, path) {
  const start = resolve(path);
  if (run.seen.has(start)) return run.seen.get(start);
  const top = run.mounts.size ? mountOf(start, run.mounts) : null;
  const climbed = [];
  let dir = start, found = null;
  for (let i = 0; i < run.maxAncestors; i++) {
    if (run.seen.has(dir)) { found = run.seen.get(dir); break; }
    climbed.push(dir);
    const info = await classifyIn(run, dir);
    if (info) { found = await describe(run, dir, info); break; }
    const parent = dirname(dir);
    if (dir === top || parent === dir) break;
    dir = parent;
  }
  for (const each of climbed) run.seen.set(each, found);
  return found;
}

// Child folders of `dir` that are repository roots: { [childPath]: Info }. Real folders only (no symlinks), never a
// mount point or a SKIP name, sorted by name, the first maxChildren probed one after another. `into` collects
// answers as they come, so a run that stops halfway keeps what it found.
async function childrenIn(run, dir, into = {}) {
  let entries;
  try { entries = await run.call(() => run.readdir(dir)); }
  catch (error) { if (error === STOP) throw error; return into; }
  const names = [];
  for (const entry of entries || []) {
    if (!entry.isDirectory() || discovery.SKIP.has(entry.name)) continue;
    if (run.mounts.has(join(dir, entry.name))) continue;
    names.push(entry.name);
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names.slice(0, run.maxChildren)) {
    const path = join(dir, name);
    const info = await classifyIn(run, path);
    if (!info) continue;
    const answer = await describe(run, path, info);
    into[path] = answer;
    run.seen.set(path, answer);
  }
  return into;
}

// Standalone forms (tests, other callers): a fresh run each; a run that hits its ceiling gives what it had.
const swallow = (error) => { if (error !== STOP) throw error; };
async function enclosing(path, options = {}) {
  try { return await enclosingIn(createRun(options), path); } catch (error) { swallow(error); return null; }
}
async function children(dir, options = {}) {
  const into = {};
  try { await childrenIn(createRun(options), dir, into); } catch (error) { swallow(error); }
  return into;
}

// { partial, dirs: { [dir]: { self, children } }, files: { [file]: Info|null } }, plus `pending` (the last fs call,
// for the caller that frees the session only once it has settled).
async function gitContext({ dirs = [], files = [] } = {}, options = {}) {
  const run = createRun(options);
  const out = { partial: false, dirs: {}, files: {} };
  try {
    for (const dir of dirs) {
      const self = await enclosingIn(run, dir);
      const entry = { self, children: {} };
      out.dirs[dir] = entry;
      await childrenIn(run, dir, entry.children);
    }
    for (const file of files) out.files[file] = await enclosingIn(run, dirname(file));
  } catch (error) { swallow(error); }
  out.partial = run.partial;
  return { ...out, pending: run.pending || Promise.resolve() };
}

// ── HTTP ───────────────────────────────────────────────────────────────────────────────────────────
function bad(message, code = 'invalid_request', status = 400) { return Object.assign(new Error(message), { code, status }); }
function pathList(value, name, max) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw bad(`${name} must be a list of at most ${max} absolute paths.`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.length > LIMITS.path || item.includes('\0') || !isAbsolute(item)) throw bad(`${name} must hold absolute paths.`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}
function parseBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Send a JSON object.');
  for (const key of Object.keys(body)) if (!KEYS.has(key)) throw bad(`Unknown field: ${key.slice(0, 40)}.`, 'unknown_key');
  if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 200) throw bad('A sessionId is required.');
  return { sessionId: body.sessionId, dirs: pathList(body.dirs, 'dirs', LIMITS.dirs), files: pathList(body.files, 'files', LIMITS.files) };
}

async function handle(server, req, res, { sendJson, readJson }, options = {}) {
  if (!requireLocal(server, req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  const refuse = (status, error, message, extra = {}) => { req.resume?.(); sendJson(res, status, { ok: false, error, message, ...extra }); };
  if (!/^application\/json\s*(?:;|$)/i.test(String(req.headers['content-type'] || ''))) { refuse(415, 'unsupported_media_type', 'Send application/json.'); return; }
  let request;
  try { request = parseBody(await readJson(req, LIMITS.bytes)); }
  catch (error) {
    if (error.code === 'too_large') refuse(413, 'too_large', 'Send at most 32 KiB.');
    else refuse(error.status || 400, error.status ? error.code : 'invalid_json', error.status ? error.message : 'Send one small JSON object.');
    return;
  }
  if (!server.persistence.get(request.sessionId)) { refuse(404, 'unknown_session', 'No such session.'); return; }
  const running = server.gitContextRuns || (server.gitContextRuns = new Set());
  if (running.has(request.sessionId)) { refuse(503, 'busy', 'Git context is still being read for this session.', { retry: true }); return; }
  running.add(request.sessionId);
  let pending = Promise.resolve();
  try {
    const answer = await gitContext(request, { ...options, ...server.gitContextOptions });
    pending = answer.pending;
    sendJson(res, 200, { ok: true, partial: answer.partial, dirs: answer.dirs, files: answer.files });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: 'git_context_failed', message: error.message });
  } finally {
    // A call abandoned at the ceiling still holds a thread: the session stays busy until it is back.
    pending.then(() => running.delete(request.sessionId));
  }
}

module.exports = { handle, gitContext, enclosing, children, worktreeOf, splitBranch, parseBody, DEFAULTS, LIMITS };
