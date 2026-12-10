'use strict';
// Fork: the read-only Changes view's server half (public/js/fork-changes-view.js).
//
//   GET /api/changes/repos?sessionId=&from=&fresh=                    -> repositories to choose from (src/fork/repo-discovery.js)
//   GET /api/changes/info?sessionId=&repo=&wt=                        -> worktrees, bases, default scope
//   GET /api/changes/summary?sessionId=&repo=&wt=&scope=&base=        -> the complete changed-file list with counts
//   GET /api/changes/file?sessionId=&repo=&wt=&scope=&base=&path=     -> one file's two sides (or its patch / a card)
//
// Nothing here writes: every git call is read-only and goes through the Git Changes plugin's hardened
// runner (plugins/git-diff/git.js: allowlisted environment, BASE_ARGS, the folder's filter drivers switched
// off by name, --ignore-submodules=dirty). The browser never names a free path or revision:
//   - sessionId must be a known session; it fixes the repository (its cwd's top level), unless `repo` picks another;
//   - `repo` is an opaque id from this module's own `repos` answer for that session (a scan of folders below the
//     session folder, or of a folder chosen with `from`); `from` is the only free path in the whole API and is only
//     listed (readdir, lstat, a few bytes of HEAD), never handed to git. A repository's folder is lstat'ed for its
//     `.git` again before git runs in it, and the filter-driver probe covers every selected tree as before;
//   - `wt` is an opaque id from this module's own `git worktree list` of that repository;
//   - `base` is a ref name that must appear in this repository's own branch list, and is resolved to a
//     merge-base commit id before it reaches git;
//   - `path` must equal a path in the changed-file list this module just computed for that scope.
// Old file contents are read by object id taken from `git diff --raw` (`cat-file --batch`), never by path.
// The worktree side is read with lstat + O_NOFOLLOW after checking the parent directory still resolves
// inside the worktree, so a symlink swapped in cannot leak another file; a symlink shows its target only.
//
// Requests need the same loopback / same-origin checks as the code view's save route. There is no token:
// see LOCAL-MAINTENANCE.md (whole-client authentication is a separate decision, and this view is read-only).
const crypto = require('crypto');
const { promises: fsp, constants } = require('fs');
const { spawn } = require('child_process');
const { join, sep, isAbsolute, dirname, basename, relative } = require('path');
const git = require('../../plugins/git-diff/git');
const { requireLocal } = require('./request-guard');
const { pathValue } = require('../files');
const { discover, LIMITS: DISCOVERY_LIMITS } = require('./repo-discovery');
const DISCOVERY_GRACE_MS = 2000;

const LISTING_REUSE_MS = 2000;   // how long a file request may reuse the listing a summary just made
const SCOPES = ['uncommitted', 'staged', 'unstaged', 'branch'];
const ZERO_OID = /^0+$/;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// Same numbers as LIMITS / heavyReason in public/js/fork-code-view.js (a test keeps them equal).
const LIMITS = { chars: 5 * 1024 * 1024, line: 10000 };
const MAX_TEXT_BYTES = LIMITS.chars;             // either side over this: a card, no body
const MAX_EDITOR_BYTES = 1024 * 1024;            // either side over this, or a very long line: the patch renderer
const MAX_PATCH_BYTES = 1536 * 1024;
const MAX_FILES = 3000;
const MAX_BASES = 200;
const MAX_COUNT_BYTES = 512 * 1024;              // untracked files larger than this are listed without a line count
const SNIFF = 8000;
const MAX_UNTRACKED = 2000;                      // untracked files listed (the plugin's cap): a repository with an un-ignored node_modules must still open
const MAX_RUNNING = 6;
const CONTEXT_TTL_MS = 5000;
const REPOS_TTL_MS = 30000;
const MAX_REPO_IDS = 400, MAX_REPO_SESSIONS = 64;
const REPO_ID = /^[0-9a-f]{16}$/;

class ChangesError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

const hash = (...parts) => crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16);
const repoIdOf = (real) => hash('repo', real);

// ── parsers (pure; exported for the tests) ─────────────────────────────────────────────────────────────
// `git status --porcelain=v2 -z`: "1 XY sub mH mI mW hH hI path", "2 XY sub mH mI mW hH hI Xscore path" + NUL +
// "origPath", "u XY sub m1 m2 m3 mW h1 h2 h3 path", "? path". Returns Map(path -> { x, y, untracked, conflict, ours? }); a
// conflicted entry carries stage 2 (our side: HEAD) as ours = { mode, oid }. `map.dirs` lists untracked directories
// (reported by --untracked-files=normal as "dir/"), which are not files and are not in the map.
function parseStatus(out) {
  const fields = String(out || '').split('\0');
  const map = new Map();
  map.dirs = [];
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const kind = record[0];
    if (kind === '?') {
      const path = record.slice(2);
      if (path && path.endsWith('/')) map.dirs.push(path);
      else if (path) map.set(path, { x: '.', y: '.', untracked: true, conflict: false });
    } else if (kind === '1' || kind === '2' || kind === 'u') {
      const count = kind === '1' ? 8 : kind === '2' ? 9 : 10;
      const parts = record.split(' ');
      const path = parts.slice(count).join(' ');
      if (kind === '2') i++;                       // the original path follows as its own record
      if (!path) continue;
      const xy = parts[1] || '..';
      const entry = { x: xy[0], y: xy[1], untracked: false, conflict: kind === 'u' };
      if (kind === 'u') entry.ours = { mode: parts[4], oid: parts[8] };
      map.set(path, entry);
    }
  }
  return map;
}

// `git diff --raw -z --no-abbrev`: ":om nm ooid noid S" NUL path NUL, and for R/C "S100" NUL old NUL new NUL.
function parseRaw(out) {
  const fields = String(out || '').split('\0');
  const records = [];
  for (let i = 0; i < fields.length; i++) {
    const head = fields[i];
    if (!head || head[0] !== ':') continue;
    const parts = head.slice(1).split(' ');
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldOid, newOid, flag] = parts;
    const letter = flag[0];
    let path, oldPath = '';
    if (letter === 'R' || letter === 'C') { oldPath = fields[++i] || ''; path = fields[++i] || ''; }
    else path = fields[++i] || '';
    if (!path) continue;
    records.push({ letter, score: Number(flag.slice(1)) || 0, oldMode, newMode, oldOid, newOid, path, oldPath });
  }
  return records;
}

// U is git's own letter for an unmerged (conflicted) path; an untracked file is '?'.
const BADGE = { M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', T: 'T', U: 'U' };

// ── git plumbing ───────────────────────────────────────────────────────────────────────────────────────
function diffSpec(scope, baseSha, committed) {
  const tree = committed ? 'HEAD' : git.EMPTY_TREE;
  if (scope === 'staged') return ['--cached', tree];
  if (scope === 'unstaged') return [];
  if (scope === 'branch') return [baseSha || tree];
  return [tree];
}
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', git.SUBMODULE_ARG, '--find-renames'];

// `cat-file --batch[-check]` with object ids on stdin. Specs are validated object ids, so nothing a path or
// a ref name says reaches stdin. Returns Map(oid -> { missing } | { size } | { size, data }).
function catFile(prefix, cwd, mode, oids, { maxBytes = 2 * MAX_TEXT_BYTES + 1024 * 1024 } = {}) {
  const wanted = [...new Set(oids)].filter((oid) => OID.test(oid));
  if (!wanted.length) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...prefix, 'cat-file', mode], { cwd, env: git.GIT_ENV, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = []; let total = 0, settled = false;
    const finish = (error) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (error) return reject(error);
      try { resolve(parseCatFile(Buffer.concat(chunks), mode === '--batch')); } catch (e) { reject(e); }
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new ChangesError('timeout', 'Git took too long.', 504)); }, git.GIT_TIMEOUT);
    child.stdout.on('data', (chunk) => {
      total += chunk.length; chunks.push(chunk);
      if (total > maxBytes) { child.kill('SIGKILL'); finish(new ChangesError('too_large', 'The file is too large to read.', 413)); }
    });
    child.on('error', (error) => finish(error));
    child.on('close', () => finish());
    child.stdin.on('error', () => {});
    child.stdin.end(wanted.join('\n') + '\n');
  });
}
function parseCatFile(buffer, withData) {
  const result = new Map();
  let at = 0;
  while (at < buffer.length) {
    const eol = buffer.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = buffer.toString('latin1', at, eol).split(' ');
    at = eol + 1;
    const oid = header[0];
    if (header[1] === 'missing') { result.set(oid, { missing: true }); continue; }
    const size = Number(header[2]);
    if (!Number.isFinite(size)) break;
    if (withData) { result.set(oid, { type: header[1], size, data: buffer.subarray(at, at + size) }); at += size + 1; }
    else result.set(oid, { type: header[1], size });
  }
  return result;
}

// The worktree side. Never follows a link, never opens a fifo, never leaves the worktree.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
function cleanRelative(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || isAbsolute(rel)) return false;
  return !rel.split('/').some((part) => part === '..' || part === '');
}
async function parentInside(root, rel) {
  try {
    const parent = await fsp.realpath(join(root, dirname(rel)));
    const base = await fsp.realpath(root);
    return parent === base || parent.startsWith(base + sep);
  } catch { return false; }
}
// Where an opened file really lives (Linux: the descriptor's link). Where that cannot be read, fall back to the
// path's realpath, which is the best check available.
async function handleInside(handle, root, rel) {
  try {
    const base = await fsp.realpath(root);
    let where;
    try { where = await fsp.readlink(`/proc/self/fd/${handle.fd}`); }
    catch { if (rel == null) return false; where = await fsp.realpath(join(root, rel)); }
    return where === base || where.startsWith(base + sep);
  } catch { return false; }
}
async function statWorktree(root, rel) {
  if (!cleanRelative(rel) || !await parentInside(root, rel)) return null;
  try { return await fsp.lstat(join(root, rel)); } catch { return null; }
}
async function readWorktree(root, rel, maxBytes) {
  const st = await statWorktree(root, rel);
  if (!st) return { missing: true };
  const abs = join(root, rel);
  if (st.isSymbolicLink()) {
    try { const target = Buffer.from(await fsp.readlink(abs)); return { symlink: true, size: target.length, data: target }; } catch { return { missing: true }; }
  }
  if (!st.isFile()) return { special: true };
  if (st.size > maxBytes) return { size: st.size, oversized: true };
  let handle;
  try {
    handle = await fsp.open(abs, OPEN_FLAGS);
    // A parent directory swapped for a link between the check above and this open: O_NOFOLLOW covers only the last
    // component, so confirm where the opened file really is.
    if (!await handleInside(handle, root, rel)) return { missing: true };
    const real = await handle.stat();
    if (!real.isFile()) return { special: true };
    if (real.size > maxBytes) return { size: real.size, oversized: true };
    const buffer = Buffer.alloc(Math.min(maxBytes, real.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes) return { size: length, oversized: true };
    return { size: length, data: buffer.subarray(0, length) };
  } catch { return { missing: true }; }
  finally { if (handle) await handle.close().catch(() => {}); }
}
// ctime too: an edit that keeps the size and restores the mtime (touch -r, cp -p) still moves it.
const statSig = (st) => `${Math.floor(st.mtimeMs)}-${Math.floor(st.ctimeMs)}-${st.size}-${st.ino}-${st.mode}`;

const looksBinary = (data) => data.subarray(0, SNIFF).includes(0);
function eolOf(text) {
  const crlf = (text.match(/\r\n/g) || []).length, lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf && lf ? 'mixed' : crlf ? 'crlf' : lf ? 'lf' : 'none';
}
function maxLine(text) {
  let longest = 0;
  for (let start = 0; start <= text.length;) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    if (end - start > longest) longest = end - start;
    start = end + 1;
  }
  return longest;
}
function countLines(data) {
  let lines = 0;
  for (const byte of data) if (byte === 0x0a) lines++;
  return data.length && data[data.length - 1] !== 0x0a ? lines + 1 : lines;
}

// ── the service ────────────────────────────────────────────────────────────────────────────────────────
class Changes {
  constructor(server, options = {}) {
    this.server = server;
    this.discovery = options.discovery || {};   // test seam: limits for repo-discovery
    this.repoLists = new Map();  // session id + from -> { at, value }: the chooser's list (30 s)
    this.repoIds = new Map();    // session id -> Map(repo id -> real path): what this session may name
    this.contexts = new Map();   // cwd -> { at, value }: the worktree list and filter drivers change rarely
    this.inflight = new Map();
    this.listings = new Map();
    this.recentListings = new Map();
    this.numstats = new Map();
    this.running = 0;
    this.counts = new Map();     // untracked file signature -> line count (survives between polls)
  }

  // One cap on concurrent work, and identical concurrent requests share one run.
  async run(key, task) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    if (this.running >= MAX_RUNNING) throw new ChangesError('busy', 'Git is busy. Try again in a moment.', 503);
    this.running++;
    const promise = Promise.resolve().then(task).finally(() => { this.running--; this.inflight.delete(key); });
    this.inflight.set(key, promise);
    return promise;
  }

  session(sessionId) {
    const entry = typeof sessionId === 'string' && sessionId.length < 200 ? this.server.persistence.get(sessionId) : null;
    if (!entry || !entry.cwd) throw new ChangesError('unknown_session', 'Unknown session.', 404);
    return entry;
  }

  // The folder git runs in: the session folder, or a repository this session's own `repos` answer listed.
  async anchor(entry, repoId) {
    if (!repoId) return entry.cwd;
    const path = REPO_ID.test(repoId) ? this.repoIds.get(entry.id)?.get(repoId) : null;
    if (!path) throw new ChangesError('bad_repo', 'Choose a repository from the list.', 400);
    let info;
    try { info = await fsp.lstat(join(path, '.git')); } catch { info = null; }
    // As in discovery: a `.git` directory or `gitdir:` file, never a link, socket or other special file.
    if (!info || (!info.isDirectory() && !info.isFile())) throw new ChangesError('not_a_repo', 'That folder is no longer a Git repository.', 409);
    return path;
  }

  rememberRepos(entry, list) {
    let ids = this.repoIds.get(entry.id);
    if (!ids) {
      ids = new Map(); this.repoIds.set(entry.id, ids);
      if (this.repoIds.size > MAX_REPO_SESSIONS) this.repoIds.delete(this.repoIds.keys().next().value);
    }
    for (const repo of list) {
      ids.delete(repo.id); ids.set(repo.id, repo.path);   // re-insert: the oldest ids fall out first
      if (ids.size > MAX_REPO_IDS) ids.delete(ids.keys().next().value);
    }
  }

  // The live folder of the session's process (Linux /proc), else the folder a plain shell last reported.
  // A deadline shared by every call of one /repos request: the walk's budget plus a grace period.
  // Reaching it also aborts `signal`, so the discovery the request gave up on stops instead of running on unseen.
  ceiling() {
    const at = Date.now() + (this.discovery.budgetMs ?? DISCOVERY_LIMITS.budgetMs) + (this.discovery.graceMs ?? DISCOVERY_GRACE_MS);
    const controller = new AbortController();
    return {
      signal: controller.signal,
      bound(promise) {
        let timer;
        return Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new ChangesError('slow_disk', 'Looking for repositories took too long: a folder may be on a disk or mount that is not answering.', 503));
          }, Math.max(0, at - Date.now()));
          timer.unref?.();
        })]).finally(() => clearTimeout(timer));
      },
    };
  }

  async liveFolder(entry) {
    const pid = this.server.sessions?.get?.(entry.id)?.terminal?.pid;
    if (pid && process.platform === 'linux') {
      try { return await fsp.readlink(`/proc/${pid}/cwd`); } catch {}
    }
    return entry.shellCwd || null;
  }

  // Repositories to choose from. `from` (an absolute path) only picks where to scan; nothing here runs git.
  async repos(query) {
    const entry = this.session(query.get('sessionId'));
    const rawFrom = query.get('from') || '';
    let from = '';
    if (rawFrom) {
      try { from = pathValue(rawFrom); } catch { throw new ChangesError('bad_from', 'Choose an absolute folder path.', 400); }
    }
    const scanFrom = from || entry.cwd;
    // Every filesystem call on this route can meet a mount that stopped answering (NFS, sshfs, autofs): all of it,
    // the folder check included, runs under one ceiling that frees the request's slot and says why.
    const ceiling = this.ceiling();
    let root = null;
    try {
      root = await ceiling.bound(fsp.realpath(scanFrom));
      if (!(await ceiling.bound(fsp.stat(root))).isDirectory()) root = null;
    } catch (error) { if (error.code === 'slow_disk') throw error; root = null; }
    if (from && !root) throw new ChangesError('bad_from', 'That folder is not available.', 400);
    const key = [entry.id, entry.cwd, rawFrom].join('\0');
    const cached = this.repoLists.get(key);
    if (cached && query.get('fresh') !== '1' && Date.now() - cached.at <= REPOS_TTL_MS) {
      this.rememberRepos(entry, cached.value.repos);
      return cached.value;
    }
    return this.run('repos|' + key, async () => {
      // The walk ends at its own budget; a call outside it (the session's or live folder's repository, a sibling, an
      // ancestor) is held to the same ceiling.
      const found = await ceiling.bound((async () => discover({ root, home: entry.cwd, live: await this.liveFolder(entry), siblings: !from, limits: this.discovery, signal: ceiling.signal }))());
      const idOf = (path) => (path ? repoIdOf(path) : null);
      const repos = found.repos.map((repo) => ({
        id: idOf(repo.path), path: repo.path, name: basename(repo.path) || repo.path,
        rel: root ? relative(root, repo.path) || '.' : repo.path,
        kind: repo.kind, branch: repo.branch, active: repo.active, where: repo.where,
      }));
      const value = { ok: true, root: root || scanFrom, home: idOf(found.home), live: idOf(found.live), partial: found.partial, scanned: found.scanned, repos };
      this.rememberRepos(entry, repos);
      this.repoLists.set(key, { at: Date.now(), value });
      if (this.repoLists.size > 64) this.repoLists.delete(this.repoLists.keys().next().value);
      return value;
    });
  }

  // The repository the session (or the chosen repository) is in, its worktrees (each with an opaque id) and the
  // selected one.
  async context(entry, wantedId, repoId = '') {
    const anchor = await this.anchor(entry, repoId);
    const cacheKey = anchor;
    let cached = this.contexts.get(cacheKey);
    if (!cached || Date.now() - cached.at > CONTEXT_TTL_MS) {
      const plain = git.makeGit();
      const home = await git.resolveRepo(plain, anchor);
      if (!home.ok) throw new ChangesError(home.code === 'no-git' ? 'no_git' : 'not_a_repo', home.message, 409);
      const listed = (await git.listWorktrees(plain, home.repoRoot).catch(() => [{ path: home.repoRoot, branch: '', detached: false }])).slice(0, 100);
      const trees = [];
      const homeReal = await fsp.realpath(home.repoRoot);
      const commonOf = async (dir) => {
        const out = await plain(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
        if (!out.ok || !out.stdout.trim()) return '';
        try { return await fsp.realpath(out.stdout.trim()); } catch { return ''; }
      };
      const homeCommon = await commonOf(home.repoRoot);
      for (const tree of listed) {
        let real;
        try { real = await fsp.realpath(tree.path); } catch { continue; }
        // `.git/worktrees/<x>/gitdir` is a plain file anyone can edit: keep a listed worktree only if it really
        // belongs to this repository (its common git dir is ours).
        if (real !== homeReal && (!homeCommon || await commonOf(real) !== homeCommon)) continue;
        trees.push({ ...tree, real, id: hash(real) });
      }
      if (!trees.some((tree) => tree.real === homeReal)) trees.unshift({ path: home.repoRoot, branch: home.branch, detached: false, real: homeReal, id: hash(homeReal) });
      const common = await plain(['rev-parse', '--path-format=absolute', '--git-common-dir'], home.repoRoot);
      const repoKey = hash(common.ok && common.stdout.trim() ? common.stdout.trim() : homeReal);
      cached = { at: Date.now(), value: { home, homeReal, trees, repoKey } };
      this.contexts.set(cacheKey, cached);
      if (this.contexts.size > 64) this.contexts.delete(this.contexts.keys().next().value);
    }
    const { home, homeReal, trees, repoKey } = cached.value;
    const selected = wantedId ? trees.find((tree) => tree.id === wantedId) : trees.find((tree) => tree.real === homeReal);
    if (!selected) throw new ChangesError('bad_worktree', 'Choose a worktree from this repository.', 400);
    const drivers = await git.probeFilterDrivers(selected.real);
    if (!drivers.ok || drivers.rejected.length) throw new ChangesError('unsafe_config', 'Cannot safely read this repository’s Git settings.', 409);
    const run = git.makeGit(drivers.usable);
    const repo = await git.resolveRepo(run, selected.real);
    if (!repo.ok) throw new ChangesError('not_a_repo', repo.message, 409);
    return { run, prefix: git.gitPrefix(drivers.usable), root: repo.repoRoot, branch: repo.branch, trees, selected, homeReal, repoKey, home };
  }

  async bases(ctx) {
    const listed = await ctx.run(['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', `--count=${MAX_BASES}`, 'refs/heads', 'refs/remotes'], ctx.root);
    if (!listed.ok) return [];
    return listed.stdout.split('\n').map((name) => name.trim()).filter((name) => name && !name.endsWith('/HEAD') && git.isValidRefName(name));
  }

  async scopeInfo(ctx, scope, baseName) {
    const head = await ctx.run(['rev-parse', '--verify', '--quiet', 'HEAD'], ctx.root);
    const committed = head.ok && !!head.stdout.trim();
    let base = { sha: '', label: committed ? 'HEAD' : 'empty repository', fallback: false };
    if (scope === 'branch') {
      if (baseName && !(await this.bases(ctx)).includes(baseName)) throw new ChangesError('bad_base', 'Choose a base from this repository’s branches.', 400);
      const resolved = await git.resolveBase(ctx.run, ctx.root, 'base', baseName || '');
      base = { sha: resolved.base, label: resolved.baseLabel, fallback: !!resolved.baseFallback };
    }
    return { committed, head: committed ? head.stdout.trim() : '', baseSha: base.sha, base };
  }

  // The complete file list for a scope: raw (what changed and how), numstat (how much), status (staged /
  // unstaged / untracked), plus one lstat per worktree-side file for a content signature.
  // Twelve sections asking for their file at once share one listing instead of each running three git commands.
  // `maxAge` (ms): a listing this recent may be reused. A summary always reads fresh; the file requests that follow
  // it (one per section, a few per refresh) reuse it, so a 4,000-file diff is listed once per refresh, not once per
  // file. A file read from a listing a moment old still reads the worktree live, and its signature then disagrees
  // with the next summary's, which the client already treats as "reload this file".
  cachedListing(ctx, scope, baseName, maxAge) {
    const recent = this.recentListings.get([ctx.root, scope, baseName || ''].join('\0'));
    return recent && Date.now() - recent.at <= maxAge ? recent.promise : null;
  }

  list(ctx, scope, baseName) {
    const key = [ctx.root, scope, baseName || ''].join('\0');
    let pending = this.listings.get(key);
    if (!pending) {
      pending = this.listNow(ctx, scope, baseName).finally(() => this.listings.delete(key));
      this.listings.set(key, pending);
      const entry = { at: Date.now(), promise: pending };
      this.recentListings.set(key, entry);
      pending.catch(() => { if (this.recentListings.get(key) === entry) this.recentListings.delete(key); });
      if (this.recentListings.size > 32) this.recentListings.delete(this.recentListings.keys().next().value);
    }
    return pending;
  }

  async listNow(ctx, scope, baseName) {
    const info = await this.scopeInfo(ctx, scope, baseName);
    const spec = diffSpec(scope, info.baseSha, info.committed);
    const statusWith = (mode) => ctx.run(['status', '--porcelain=v2', '-z', `--untracked-files=${mode}`, git.SUBMODULE_ARG], ctx.root);
    let [raw, status] = await Promise.all([
      ctx.run(['diff', ...DIFF_FLAGS, '-z', '--raw', '--no-abbrev', ...spec], ctx.root),
      statusWith('all'),
    ]);
    // numstat reads every changed file in full, which is what a 3 s poll pays for on a huge file. Run it only when
    // the file list or one of the changed files' stat signatures moved since the last listing of this scope.
    const numstat = await this.numstatFor(ctx, spec, raw, status);
    // Tens of thousands of untracked files (an un-ignored node_modules) overflow git's output buffer. Fall back to
    // one row per untracked directory, then to none, so the tracked changes still open.
    let untrackedMode = 'all';
    if (!status.ok && !status.timedOut) { untrackedMode = 'normal'; status = await statusWith('normal'); }
    if (!status.ok && !status.timedOut) { untrackedMode = 'none'; status = await statusWith('no'); }
    if (!raw.ok) throw new ChangesError(raw.timedOut ? 'timeout' : 'git_failed', raw.timedOut ? 'Git took too long. Try refreshing.' : 'The changes could not be read.', raw.timedOut ? 504 : 500);
    if (!numstat.ok || !status.ok) throw new ChangesError('git_failed', 'The changes could not be read.', 500);
    const counts = new Map(git.parseNumstat(numstat.stdout).map((entry) => [entry.path, entry]));
    const marks = parseStatus(status.stdout);
    const files = [];
    // A conflicted path appears in raw output twice (as U and as M) or as an unmerged record; show it once, with our
    // side (stage 2, which is HEAD's) as the old side and the worktree, conflict markers included, as the new.
    const records = [];
    const conflicted = new Set();
    for (const [path, mark] of marks) {
      if (!mark.conflict) continue;
      conflicted.add(path);
      records.push({ letter: 'U', score: 0, oldMode: mark.ours.mode, newMode: scope === 'staged' ? '000000' : mark.ours.mode, oldOid: mark.ours.oid, newOid: '0'.repeat(40), path, oldPath: '' });
    }
    for (const record of parseRaw(raw.stdout)) if (!conflicted.has(record.path)) records.push(record);
    for (const record of records) {
      const mark = marks.get(record.path);
      const count = counts.get(record.path);
      // Every scope but Staged has the worktree on its new side. (The raw record's new object id is not a reliable
      // "differs from the worktree" signal: a renamed file reports the index blob even when the worktree has moved on.)
      const worktreeSide = scope !== 'staged' && record.letter !== 'D';
      files.push({
        path: record.path, oldPath: record.oldPath, status: BADGE[record.letter] || 'M',
        additions: count ? count.additions : 0, deletions: count ? count.deletions : 0, binary: !!(count && count.isBinary),
        oldMode: record.oldMode, newMode: record.newMode, oldOid: record.oldOid, newOid: record.newOid, score: record.score,
        flags: {
          staged: scope === 'staged' || !!(mark && mark.x !== '.' && mark.x !== '?'),
          unstaged: scope === 'unstaged' || !!(mark && mark.y !== '.'),
          untracked: false, conflict: !!(mark && mark.conflict) || record.letter === 'U',
          committed: scope === 'branch' && !mark,
        },
        worktreeSide,
      });
    }
    let untrackedMore = 0;
    if (scope !== 'staged') {
      const known = new Set(files.map((file) => file.path));
      let shown = 0;
      for (const [path, mark] of marks) {
        if (!mark.untracked || known.has(path)) continue;
        if (shown >= MAX_UNTRACKED) { untrackedMore++; continue; }
        shown++;
        files.push({
          path, oldPath: '', status: '?', additions: 0, deletions: 0, binary: false, oldMode: '000000', newMode: '100644',
          oldOid: '0'.repeat(40), newOid: '0'.repeat(40), score: 0,
          flags: { staged: false, unstaged: false, untracked: true, conflict: false, committed: false }, worktreeSide: true,
        });
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const truncated = Math.max(0, files.length - MAX_FILES);
    if (truncated) files.length = MAX_FILES;
    await this.signatures(ctx, files);
    const untrackedDirs = scope !== 'staged' ? marks.dirs.length : 0;
    return { ...info, scope, files, truncated, untracked: { more: untrackedMore, directories: untrackedDirs, unknown: untrackedMode === 'none' && scope !== 'staged' } };
  }

  async numstatFor(ctx, spec, raw, status) {
    const run = () => ctx.run(['diff', ...DIFF_FLAGS, '-z', '--numstat', ...spec], ctx.root);
    if (!raw.ok || !status.ok) return run();
    const stats = [];
    for (const record of parseRaw(raw.stdout)) {
      if (record.letter === 'D') continue;
      const st = await statWorktree(ctx.root, record.path);
      stats.push(record.path + ':' + (st ? statSig(st) : 'gone'));
    }
    const key = [ctx.root, ...spec].join('\0');
    const fingerprint = hash(raw.stdout, status.stdout, ...stats);
    const hit = this.numstats.get(key);
    if (hit && hit.fingerprint === fingerprint) return hit.result;
    const result = await run();
    if (result.ok) { this.numstats.set(key, { fingerprint, result }); if (this.numstats.size > 32) this.numstats.delete(this.numstats.keys().next().value); }
    return result;
  }

  async signatures(ctx, files) {
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const file = files[next++];
        let sig = `${file.oldOid}>${file.newOid}:${file.oldMode}>${file.newMode}`;
        if (file.worktreeSide) {
          const st = await statWorktree(ctx.root, file.path);
          sig += st ? ':' + statSig(st) : ':gone';
          if (st && file.status === '?') await this.countUntracked(ctx.root, file, st, sig);
        }
        file.sig = hash(sig);
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
  }

  async countUntracked(root, file, st, sig) {
    const key = ctx_key(root, file.path, sig);
    let cached = this.counts.get(key);
    if (!cached) {
      cached = { additions: 0, binary: false, large: false };
      if (st.isSymbolicLink()) cached.additions = 1;
      else if (st.isFile() && st.size > MAX_COUNT_BYTES) cached.large = true;
      else if (st.isFile()) {
        const read = await readWorktree(root, file.path, MAX_COUNT_BYTES);
        if (read.data) { cached.binary = looksBinary(read.data); cached.additions = cached.binary ? 0 : countLines(read.data); }
      }
      this.counts.set(key, cached);
      if (this.counts.size > 6000) this.counts.delete(this.counts.keys().next().value);
    }
    file.additions = cached.additions; file.binary = file.binary || cached.binary; file.large = cached.large;
  }

  publicFile(file) {
    return {
      path: file.path, oldPath: file.oldPath || undefined, status: file.status, additions: file.additions, deletions: file.deletions,
      binary: file.binary || undefined, large: file.large || undefined, flags: file.flags, sig: file.sig,
      mode: file.oldMode !== file.newMode && !ZERO_OID.test(file.oldMode) && !ZERO_OID.test(file.newMode) ? [file.oldMode, file.newMode] : undefined,
      symlink: file.newMode === '120000' || file.oldMode === '120000' || undefined,
      submodule: file.newMode === '160000' || file.oldMode === '160000' || undefined,
    };
  }

  scopeParam(query) {
    const scope = query.get('scope') || 'uncommitted';
    if (!SCOPES.includes(scope)) throw new ChangesError('bad_scope', 'Invalid scope.', 400);
    const base = query.get('base') || '';
    if (base && (base.length > 200 || !git.isValidRefName(base))) throw new ChangesError('bad_base', 'Invalid base.', 400);
    return { scope, base };
  }

  async info(query) {
    const entry = this.session(query.get('sessionId'));
    const repoId = query.get('repo') || '';
    return this.run('info|' + entry.id + '|' + repoId + '|' + (query.get('wt') || ''), async () => {
      const ctx = await this.context(entry, query.get('wt') || '', repoId);
      const worker = !!entry.workerWorktree && await fsp.realpath(entry.workerWorktree).then((real) => real === ctx.selected.real, () => false);
      const isWorker = worker || /^clideck\/worker-/.test(ctx.selected.branch || '');
      return {
        ok: true, repoKey: ctx.repoKey, root: ctx.root, branch: ctx.branch, selected: ctx.selected.id,
        repo: { id: repoIdOf(ctx.homeReal), path: ctx.homeReal, name: basename(ctx.homeReal) },
        worktrees: ctx.trees.map((tree) => ({ id: tree.id, path: tree.real, name: basename(tree.real), branch: tree.branch, detached: tree.detached, main: tree.real === ctx.trees[0].real, home: tree.real === ctx.homeReal })),
        defaultScope: isWorker ? 'branch' : 'uncommitted', bases: await this.bases(ctx),
      };
    });
  }

  async summary(query) {
    const entry = this.session(query.get('sessionId'));
    const { scope, base } = this.scopeParam(query);
    const repoId = query.get('repo') || '';
    return this.run(['summary', entry.id, repoId, query.get('wt'), scope, base].join('|'), async () => {
      const ctx = await this.context(entry, query.get('wt') || '', repoId);
      const listing = await this.list(ctx, scope, base);
      const files = listing.files.map((file) => this.publicFile(file));
      const additions = files.reduce((sum, file) => sum + file.additions, 0), deletions = files.reduce((sum, file) => sum + file.deletions, 0);
      return {
        ok: true, scope, branch: ctx.branch, head: listing.head, base: listing.base, files, truncated: listing.truncated,
        untracked: listing.untracked,
        totals: { files: files.length, additions, deletions },
        revision: hash(scope, listing.base.sha, JSON.stringify(files), JSON.stringify(listing.untracked)),
      };
    });
  }

  // One file. Never throws for "too big" or "binary": those are cards, and the list stays complete.
  async file(query) {
    const entry = this.session(query.get('sessionId'));
    const { scope, base } = this.scopeParam(query);
    const path = query.get('path') || '';
    const repoId = query.get('repo') || '';
    return this.run(['file', entry.id, repoId, query.get('wt'), scope, base, path, query.get('format')].join('|'), async () => {
      const ctx = await this.context(entry, query.get('wt') || '', repoId);
      const cached = this.cachedListing(ctx, scope, base, LISTING_REUSE_MS);
      let listing = await (cached || this.list(ctx, scope, base));
      let file = listing.files.find((item) => item.path === path);   // the only way a path is accepted
      // A listing reused from a moment ago must still describe this file: if the file is not in it, or its stat
      // moved since, list again before answering.
      if (cached && (!file || await this.moved(ctx, file))) { listing = await this.list(ctx, scope, base); file = listing.files.find((item) => item.path === path); }
      if (!file) throw new ChangesError('not_changed', 'That file is not in the changed list.', 404);
      return { ok: true, ...await this.content(ctx, listing, file, query.get('format') === 'patch') };
    });
  }

  async moved(ctx, file) {
    if (!file.worktreeSide) return false;
    const st = await statWorktree(ctx.root, file.path);
    return file.sig !== hash(`${file.oldOid}>${file.newOid}:${file.oldMode}>${file.newMode}` + ':' + (st ? statSig(st) : 'gone'));
  }

  async content(ctx, listing, file, forcePatch = false) {
    const result = { ...this.publicFile(file), scope: listing.scope };
    if (file.newMode === '160000' || file.oldMode === '160000') return { ...result, kind: 'submodule', oldOid: ZERO_OID.test(file.oldOid) ? '' : file.oldOid, newOid: ZERO_OID.test(file.newOid) ? '' : file.newOid };
    const oldExists = !ZERO_OID.test(file.oldOid) && file.status !== 'A' && file.status !== '?';
    const newExists = file.status !== 'D';
    const sizes = { old: null, new: null };
    // Sizes first (cheap): a side over the cap is never read.
    const checks = await catFile(ctx.prefix, ctx.root, '--batch-check', [oldExists ? file.oldOid : '', !file.worktreeSide && newExists ? file.newOid : '']);
    if (oldExists) { const c = checks.get(file.oldOid); sizes.old = c && c.size != null ? c.size : null; }
    let worktree = null;
    if (newExists && file.worktreeSide) {
      worktree = await readWorktree(ctx.root, file.path, MAX_TEXT_BYTES);
      if (worktree.special) return { ...result, kind: 'card', reason: 'special', note: 'Not a regular file.' };
      sizes.new = worktree.missing ? null : worktree.size;
    } else if (newExists) { const c = checks.get(file.newOid); sizes.new = c && c.size != null ? c.size : null; }
    result.sizes = sizes;
    if (file.status === 'U' && listing.scope === 'staged') return { ...result, kind: 'card', reason: 'conflict', note: 'This file has an unresolved merge conflict, so it has no staged version yet.' };
    if (file.binary) return { ...result, kind: 'binary' };
    if ((sizes.old || 0) > MAX_TEXT_BYTES || (sizes.new || 0) > MAX_TEXT_BYTES || (worktree && worktree.oversized)) return { ...result, kind: 'card', reason: 'large' };

    let blobs;
    try { blobs = await catFile(ctx.prefix, ctx.root, '--batch', [oldExists ? file.oldOid : '', !file.worktreeSide && newExists ? file.newOid : '']); }
    catch (error) { if (error && error.code === 'too_large') return { ...result, kind: 'card', reason: 'large' }; throw error; }
    const oldData = oldExists ? (blobs.get(file.oldOid) || {}).data || null : null;
    let newData = null;
    if (newExists) newData = file.worktreeSide ? (worktree && worktree.data) || null : (blobs.get(file.newOid) || {}).data || null;
    if ((oldExists && !oldData) || (newExists && !newData && !(worktree && worktree.missing))) return { ...result, kind: 'card', reason: 'unreadable', note: 'This file could not be read.' };
    if ((oldData && looksBinary(oldData)) || (newData && looksBinary(newData))) return { ...result, kind: 'binary' };

    const decode = (data) => (data ? data.toString('utf8') : null);
    const oldRaw = decode(oldData), newRaw = decode(newData);
    const lossy = [oldRaw, newRaw].some((text) => text != null && text.includes('�'));
    const eol = { old: oldRaw == null ? 'none' : eolOf(oldRaw), new: newRaw == null ? 'none' : eolOf(newRaw) };
    const norm = (text) => (text == null ? null : text.replace(/\r\n/g, '\n'));
    const oldText = norm(oldRaw), newText = norm(newRaw);
    result.eol = eol; result.lossy = lossy || undefined;
    if ((oldText == null || newText == null) && !oldText && !newText) return { ...result, kind: 'card', reason: 'empty', note: file.status === 'D' ? 'An empty file was deleted.' : 'This file is empty.' };
    if (oldText != null && oldText === newText) return { ...result, kind: 'identical' };   // a mode or line-ending change only
    const heavy = forcePatch || Math.max(sizes.old || 0, sizes.new || 0) > MAX_EDITOR_BYTES || Math.max(maxLine(oldText || ''), maxLine(newText || '')) > LIMITS.line;
    if (heavy) return { ...result, ...await this.patch(ctx, listing, file, newText) };
    return { ...result, kind: 'text', old: oldText, new: newText };
  }

  // The fallback body for a file the editor should not diff: git's own patch (or one made up for an untracked file).
  async patch(ctx, listing, file, newText) {
    if (file.status === '?') {
      const lines = newText.split('\n'); if (lines.at(-1) === '') lines.pop();
      const text = `diff --git a/${file.path} b/${file.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${file.path}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((line) => '+' + line).join('\n') + '\n';
      return Buffer.byteLength(text) > MAX_PATCH_BYTES ? { kind: 'card', reason: 'large' } : { kind: 'patch', patch: text };
    }
    const spec = diffSpec(listing.scope, listing.baseSha, listing.committed);
    const paths = [...new Set([file.oldPath, file.path].filter(Boolean))];
    const out = await ctx.run(['--literal-pathspecs', 'diff', ...DIFF_FLAGS, '-U3', ...spec, '--', ...paths], ctx.root);
    if (!out.ok || Buffer.byteLength(out.stdout) > MAX_PATCH_BYTES) return { kind: 'card', reason: 'large' };
    return { kind: 'patch', patch: out.stdout };
  }
}
const ctx_key = (root, path, sig) => root + '\0' + path + '\0' + sig;

const services = new WeakMap();
const serviceFor = (server) => { if (!services.has(server)) services.set(server, new Changes(server)); return services.get(server); };

const ROUTE = /^\/api\/changes\/(repos|info|summary|file)$/;
async function handle(server, req, res, pathname, { sendJson }) {
  const match = ROUTE.exec(pathname);
  if (!match || req.method !== 'GET') return false;
  if (!requireLocal(server, req, res)) return true;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const query = new URL(req.url, 'http://localhost').searchParams;
    sendJson(res, 200, await serviceFor(server)[match[1]](query));
  } catch (error) {
    if (!(error instanceof ChangesError)) console.error('[changes]', error && error.message);
    sendJson(res, error.status || 500, { ok: false, error: error.code || 'changes_failed', message: error instanceof ChangesError ? error.message : 'The changes could not be read.', ...(error.code === 'busy' ? { retry: true } : {}) });
  }
  return true;
}

module.exports = { handleInside, handle, Changes, ChangesError, parseStatus, parseRaw, parseCatFile, diffSpec, readWorktree, statWorktree, cleanRelative, LIMITS, SCOPES };
