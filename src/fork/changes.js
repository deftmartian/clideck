'use strict';
// Fork: the read-only Changes view's server half (public/js/fork-changes-view.js).
//
//   GET /api/changes/repos?sessionId=&from=&fresh=                    -> repositories to choose from (src/fork/repo-discovery.js)
//   GET /api/changes/info?sessionId=&repo=&wt=                        -> worktrees, bases, default scope
//   GET /api/changes/summary?sessionId=&repo=&wt=&scope=&base=        -> the complete changed-file list with counts
//   GET /api/changes/file?sessionId=&repo=&wt=&scope=&base=&path=     -> one file's two sides (or its patch / a card)
//   ...&scope=pinned&from=<oid>&to=<oid> on summary / file            -> a fixed commit or range (no worktree, no status)
//   POST /api/changes/open  (CLI only: `clideck changes`)              -> resolve a scope / commit / range, broadcast changes.open
//
// Pinned diffs: the browser sends only full hex object ids (40 or 64), each checked again with
// `rev-parse --verify --quiet <oid>^{commit}` (or equal to the empty tree of that hash length) before `git diff`
// sees it. Symbolic revisions (`HEAD~2`, `main...feature`) are resolved only by POST /open, whose caller is the CLI:
// it must be loopback, carry no Origin and no Sec-Fetch-Site (so no page, not even this app's own, can reach it),
// send JSON, name a live session, and its revisions pass an allowlist before `rev-parse` sees them.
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
const { resolveLiveCaller } = require('../session-agents');
const { showOwner } = require('./side-shells');
const DISCOVERY_GRACE_MS = 2000;

const LISTING_REUSE_MS = 2000;   // how long a file request may reuse the listing a summary just made
const PINNED_REUSE_MS = 5 * 60 * 1000;   // a pinned listing names object ids only: it cannot go stale
// The live scopes the browser may ask for. `pinned` (a fixed commit or range) is separate on purpose: it is not a
// scope of the worktree, and every predicate below names the scopes that read the worktree rather than the one
// that does not, so a new scope can never inherit worktree reads by accident.
const SCOPES = ['uncommitted', 'staged', 'unstaged', 'branch'];
const WORKTREE_SCOPES = new Set(['uncommitted', 'unstaged', 'branch']);   // the new side is the worktree
const ZERO_OID = /^0+$/;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// The empty tree of each object format (`git hash-object -t tree /dev/null` under sha1 / sha256): a root commit's
// "parent". Picked by the length of the commit id it pairs with, so a SHA-256 repository never gets the SHA-1 one.
const EMPTY_TREES = { 40: git.EMPTY_TREE, 64: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321' };
const emptyTreeFor = (oid) => EMPTY_TREES[String(oid).length] || '';
// git's own time limit, as people read it ("15 s"): messages follow plugins/git-diff/git.js rather than repeat it.
const gitSeconds = () => Math.round(git.GIT_TIMEOUT / 1000) + ' s';
const MAX_OPEN_BYTES = 4096;
const OPEN_KEYS = new Set(['sessionId', 'cwd', 'repo', 'scope', 'base', 'commit', 'range', 'file', 'split']);
const RANGE = /^(.+?)(\.{2,3})(.+)$/;
const MAX_LABEL = 80;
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
// `pinned` ({ from, to }, verified object ids) is the whole spec of a pinned diff: two trees, no worktree, no index.
function diffSpec(scope, baseSha, committed, pinned) {
  if (scope === 'pinned') return pinned && pinned.from && pinned.to ? [pinned.from, pinned.to] : null;
  const tree = committed ? 'HEAD' : git.EMPTY_TREE;
  if (scope === 'staged') return ['--cached', tree];
  if (scope === 'unstaged') return [];
  if (scope === 'branch') return [baseSha || tree];
  return [tree];
}
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', git.SUBMODULE_ARG, '--find-renames'];
const NO_RENAME_FLAGS = DIFF_FLAGS.map((flag) => (flag === '--find-renames' ? '--no-renames' : flag));
const listKey = (ctx, p) => [ctx.root, p.scope, p.base || '', p.from || '', p.to || ''].join('\0');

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

  // A commit id this repository really has, as `rev-parse` prints it, or ''. Never throws for "no such commit";
  // a git timeout is an error of its own.
  async commitOid(ctx, rev) {
    const out = await ctx.run(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], ctx.root);
    if (out.timedOut) throw new ChangesError('timeout', 'Git took too long to resolve a revision.', 504);
    const oid = out.ok ? out.stdout.trim() : '';
    return HEX_OID.test(oid) ? oid : '';
  }

  // The browser's pinned ids, checked against this repository before any diff runs: `to` a commit, `from` a commit
  // or the empty tree of `to`'s object format (a root commit's diff).
  async verifyPinned(ctx, { from, to }) {
    if (await this.commitOid(ctx, to) !== to) throw new ChangesError('bad_revision', 'That commit is not in this repository.', 404);
    if (from !== emptyTreeFor(to) && await this.commitOid(ctx, from) !== from) throw new ChangesError('bad_revision', 'That commit is not in this repository.', 404);
  }

  async scopeInfo(ctx, scope, baseName, pinned) {
    if (scope === 'pinned') {
      await this.verifyPinned(ctx, pinned);
      return { committed: true, head: pinned.to, baseSha: pinned.from, base: { sha: pinned.from, label: pinned.from.slice(0, 10), fallback: false }, pinned: { from: pinned.from, to: pinned.to } };
    }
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
  // `p` is { scope, base, from, to } (scopeParam). Every key below carries all four, so two commits or ranges in one
  // worktree never share a listing.
  cachedListing(ctx, p, maxAge) {
    const recent = this.recentListings.get(listKey(ctx, p));
    return recent && Date.now() - recent.at <= maxAge ? recent.promise : null;
  }

  list(ctx, p) {
    const key = listKey(ctx, p);
    let pending = this.listings.get(key);
    if (!pending) {
      pending = this.listNow(ctx, p).finally(() => this.listings.delete(key));
      this.listings.set(key, pending);
      const entry = { at: Date.now(), promise: pending };
      this.recentListings.set(key, entry);
      pending.catch(() => { if (this.recentListings.get(key) === entry) this.recentListings.delete(key); });
      if (this.recentListings.size > 32) this.recentListings.delete(this.recentListings.keys().next().value);
    }
    return pending;
  }

  async listNow(ctx, p) {
    const { scope } = p;
    const info = await this.scopeInfo(ctx, scope, p.base, p);
    if (scope === 'pinned') return this.listPinned(ctx, info);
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
      // Uncommitted, Unstaged and Branch have the worktree on their new side. (The raw record's new object id is not a
      // reliable "differs from the worktree" signal: a renamed file reports the index blob even when the worktree has
      // moved on.)
      const worktreeSide = WORKTREE_SCOPES.has(scope) && record.letter !== 'D';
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
    if (WORKTREE_SCOPES.has(scope)) {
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
    const untrackedDirs = WORKTREE_SCOPES.has(scope) ? marks.dirs.length : 0;
    return { ...info, scope, files, truncated, untracked: { more: untrackedMore, directories: untrackedDirs, unknown: untrackedMode === 'none' && WORKTREE_SCOPES.has(scope) } };
  }

  // A fixed commit or range: two trees and nothing else. No `git status`, no lstat, no worktree read: both sides come
  // from `cat-file --batch` by object id. A partial (blobless) clone has trees but not every blob, and git.js forbids
  // fetching them (GIT_NO_LAZY_FETCH), so --numstat may fail where --raw succeeds: the list still opens, without
  // line counts. Rename detection reads blobs too; a raw listing that fails with it is retried without it.
  async listPinned(ctx, info) {
    const spec = diffSpec('pinned', '', true, info.pinned);
    const rawWith = (flags) => ctx.run(['diff', ...flags, '-z', '--raw', '--no-abbrev', ...spec], ctx.root);
    const timedOut = () => new ChangesError('timeout', `The range diff timed out: git took longer than ${gitSeconds()}. Try a smaller range or a single commit.`, 504);
    let [raw, numstat] = await Promise.all([rawWith(DIFF_FLAGS), ctx.run(['diff', ...DIFF_FLAGS, '-z', '--numstat', ...spec], ctx.root)]);
    if (!raw.ok && !raw.timedOut) raw = await rawWith(NO_RENAME_FLAGS);
    if (!raw.ok) throw raw.timedOut ? timedOut() : new ChangesError('git_failed', 'The changes could not be read.', 500);
    const countsKnown = numstat.ok;
    // Why the counts are missing: a numstat that ran out of time is not a partial clone, and the notice says which.
    const countsUnknown = countsKnown ? false : numstat.timedOut ? 'timeout' : 'partial';
    const counts = new Map(countsKnown ? git.parseNumstat(numstat.stdout).map((entry) => [entry.path, entry]) : []);
    const files = parseRaw(raw.stdout).map((record) => {
      const count = counts.get(record.path);
      return {
        path: record.path, oldPath: record.oldPath, status: BADGE[record.letter] || 'M',
        additions: count ? count.additions : 0, deletions: count ? count.deletions : 0, binary: !!(count && count.isBinary),
        countsUnknown: !countsKnown || undefined,
        oldMode: record.oldMode, newMode: record.newMode, oldOid: record.oldOid, newOid: record.newOid, score: record.score,
        flags: { staged: false, unstaged: false, untracked: false, conflict: false, committed: true },
        worktreeSide: false,
      };
    });
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const truncated = Math.max(0, files.length - MAX_FILES);
    if (truncated) files.length = MAX_FILES;
    await this.signatures(ctx, files);
    return { ...info, scope: 'pinned', files, truncated, countsUnknown, untracked: { more: 0, directories: 0, unknown: false } };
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
      binary: file.binary || undefined, large: file.large || undefined, countsUnknown: file.countsUnknown || undefined, flags: file.flags, sig: file.sig,
      mode: file.oldMode !== file.newMode && !ZERO_OID.test(file.oldMode) && !ZERO_OID.test(file.newMode) ? [file.oldMode, file.newMode] : undefined,
      symlink: file.newMode === '120000' || file.oldMode === '120000' || undefined,
      submodule: file.newMode === '160000' || file.oldMode === '160000' || undefined,
    };
  }

  // -> { scope, base, from, to }. A pinned diff is named by two full hex object ids of one length and nothing else;
  // they are checked against the repository (verifyPinned) before git diffs them.
  scopeParam(query) {
    const scope = query.get('scope') || 'uncommitted';
    if (scope === 'pinned') {
      const from = query.get('from') || '', to = query.get('to') || '';
      if (!HEX_OID.test(from) || !HEX_OID.test(to) || from.length !== to.length) throw new ChangesError('bad_revision', 'A pinned diff needs two full commit ids.', 400);
      if (query.get('base')) throw new ChangesError('bad_base', 'A pinned diff has no base.', 400);
      return { scope, base: '', from, to };
    }
    if (!SCOPES.includes(scope)) throw new ChangesError('bad_scope', 'Invalid scope.', 400);
    const base = query.get('base') || '';
    if (base && (base.length > 200 || !git.isValidRefName(base))) throw new ChangesError('bad_base', 'Invalid base.', 400);
    return { scope, base, from: '', to: '' };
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
    const p = this.scopeParam(query);
    const repoId = query.get('repo') || '';
    return this.run(['summary', entry.id, repoId, query.get('wt'), p.scope, p.base, p.from, p.to].join('|'), async () => {
      const ctx = await this.context(entry, query.get('wt') || '', repoId);
      const listing = await this.list(ctx, p);
      const files = listing.files.map((file) => this.publicFile(file));
      const additions = files.reduce((sum, file) => sum + file.additions, 0), deletions = files.reduce((sum, file) => sum + file.deletions, 0);
      return {
        ok: true, scope: p.scope, branch: ctx.branch, head: listing.head, base: listing.base, files, truncated: listing.truncated,
        untracked: listing.untracked,
        ...(listing.pinned && { pinned: listing.pinned }),
        ...(listing.countsUnknown && { countsUnknown: true, countsReason: listing.countsUnknown === 'timeout' ? 'timeout' : 'partial', ...(listing.countsUnknown === 'timeout' && { timeoutSeconds: Math.round(git.GIT_TIMEOUT / 1000) }) }),
        totals: { files: files.length, additions, deletions },
        // The branch and HEAD too: `git switch -c next` on a clean tree changes neither file, yet the toolbar and the
        // footer name the branch, so the view must repaint.
        revision: hash(p.scope, listing.base.sha, p.from, p.to, ctx.branch || '', listing.head || '', JSON.stringify(files), JSON.stringify(listing.untracked)),
      };
    });
  }

  // One file. Never throws for "too big" or "binary": those are cards, and the list stays complete.
  async file(query) {
    const entry = this.session(query.get('sessionId'));
    const p = this.scopeParam(query);
    const path = query.get('path') || '';
    const repoId = query.get('repo') || '';
    return this.run(['file', entry.id, repoId, query.get('wt'), p.scope, p.base, p.from, p.to, path, query.get('format')].join('|'), async () => {
      const ctx = await this.context(entry, query.get('wt') || '', repoId);
      const cached = this.cachedListing(ctx, p, p.scope === 'pinned' ? PINNED_REUSE_MS : LISTING_REUSE_MS);
      let listing = await (cached || this.list(ctx, p));
      let file = listing.files.find((item) => item.path === path);   // the only way a path is accepted
      // A listing reused from a moment ago must still describe this file: if the file is not in it, or its stat
      // moved since, list again before answering.
      if (cached && (!file || await this.moved(ctx, file))) { listing = await this.list(ctx, p); file = listing.files.find((item) => item.path === path); }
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
    const spec = diffSpec(listing.scope, listing.baseSha, listing.committed, listing.pinned);
    if (!spec) return { kind: 'card', reason: 'unreadable', note: 'This file could not be read.' };
    const paths = [...new Set([file.oldPath, file.path].filter(Boolean))];
    const out = await ctx.run(['--literal-pathspecs', 'diff', ...DIFF_FLAGS, '-U3', ...spec, '--', ...paths], ctx.root);
    if (!out.ok || Buffer.byteLength(out.stdout) > MAX_PATCH_BYTES) return { kind: 'card', reason: 'large' };
    return { kind: 'patch', patch: out.stdout };
  }

  // ── POST /api/changes/open (`clideck changes`) ──
  // The caller's session (a side shell's parent, as for `clideck show`) gets one changes.open event: its live
  // Changes tab moved to a repository / scope / base, or its pinned tab showing a commit or range as object ids.
  async open(body) {
    const o = parseOpen(body);
    const caller = resolveLiveCaller(this.server.persistence.list(), this.server.sessions, o.sessionId);
    if (!caller) throw new ChangesError('unknown_session', 'Caller session is not active.', 404);
    const owner = showOwner(this.server, caller).entry;
    // The repository is found exactly as the chooser finds one (classify: a `.git` folder or `gitdir:` file, never a
    // link; bare repositories are not repositories), under the same ceiling, and registered as an opaque id of the
    // owning session. git itself only ever runs in it through context() (anchor + filter-driver probe) below.
    const target = o.repo || o.cwd;
    const ceiling = this.ceiling();
    const found = await ceiling.bound(discover({ root: null, home: target, live: null, siblings: false, limits: this.discovery, signal: ceiling.signal }));
    const repo = found.home ? found.repos.find((item) => item.path === found.home) : null;
    if (!repo) throw new ChangesError('not_a_repo', o.repo ? 'That folder is not inside a Git repository.' : 'This folder is not inside a Git repository. Use --repo <path>.', 409);
    const repoId = repoIdOf(repo.path);
    this.rememberRepos(owner, [{ id: repoId, path: repo.path }]);
    const request = await this.run(['open', owner.id, repoId, JSON.stringify(o)].join('|'), async () => {
      const ctx = await this.context(owner, '', repoId);
      const out = { repo: repoId, repoName: basename(repo.path) || repo.path, repoPath: repo.path };
      if (o.mode === 'live') {
        if (o.base && !(await this.bases(ctx)).includes(o.base)) throw new ChangesError('bad_base', `"${o.base}" is not a branch of this repository.`, 400);
        Object.assign(out, { mode: 'live', ...(o.scope && { scope: o.scope }), ...(o.base && { base: o.base }) });
      } else if (o.mode === 'commit') {
        const to = await this.commitOid(ctx, o.commit);
        if (!to) throw new ChangesError('bad_revision', `Not a commit in this repository: ${o.commit}`, 400);
        // `<commit> [parent...]`. A git failure is an error, never "no parents": that would diff against nothing.
        const listed = await ctx.run(['rev-list', '--parents', '-n', '1', to, '--'], ctx.root);
        if (listed.timedOut) throw new ChangesError('timeout', 'Git took too long to read that commit.', 504);
        const ids = listed.ok ? listed.stdout.trim().split(/\s+/) : [];
        if (ids[0] !== to || !ids.every((id) => HEX_OID.test(id) && id.length === to.length)) throw new ChangesError('git_failed', 'That commit’s parents could not be read.', 500);
        const parents = ids.slice(1);
        const from = parents.length ? parents[0] : emptyTreeFor(to);
        // No parent listed is a root commit, or the boundary of a shallow clone (`clone --depth 1`), whose parent is
        // grafted away. The raw commit object tells them apart: only the boundary still names a parent.
        const orphan = parents.length ? '' : await this.parentless(ctx, to);
        const note = parents.length > 1 ? ' (vs first parent)' : parents.length ? '' : orphan === 'shallow' ? ' (shallow clone: parent not fetched)' : ' (root)';
        Object.assign(out, { mode: 'pinned', from, to, label: `Commit ${to.slice(0, 7)}${note}`, ...(parents.length > 1 && { mergeFirstParent: true }) });
      } else {
        const left = await this.commitOid(ctx, o.left), right = await this.commitOid(ctx, o.right);
        if (!left) throw new ChangesError('bad_revision', `Not a commit in this repository: ${o.left}`, 400);
        if (!right) throw new ChangesError('bad_revision', `Not a commit in this repository: ${o.right}`, 400);
        let from = left;
        if (o.dots === '...') {
          const base = await ctx.run(['merge-base', left, right], ctx.root);
          if (base.timedOut) throw new ChangesError('timeout', 'Git took too long to find the merge base.', 504);
          from = base.ok ? base.stdout.trim() : '';
          if (!HEX_OID.test(from)) throw new ChangesError('no_merge_base', `${o.left} and ${o.right} have no common ancestor.`, 400);
        }
        const symbolic = cap(`${o.left}${o.dots}${o.right}`, 56);
        Object.assign(out, { mode: 'pinned', from, to: right, label: `${symbolic} (${from.slice(0, 7)}..${right.slice(0, 7)})` });
      }
      if (out.label) out.label = cap(out.label, MAX_LABEL);
      if (o.file) out.file = await this.repoRelative(ctx, o.file, o.fileTyped);
      if (o.split) out.split = true;
      return out;
    });
    const delivered = deliveries(this.server);
    this.server.broadcast({ type: 'changes.open', sessionId: owner.id, request });
    return { ok: true, delivered, sessionId: owner.id, request };
  }

  // 'shallow' when a commit that `rev-list --parents` shows without parents still has a `parent` header in its own
  // object (a shallow clone's boundary), else 'root'. A failed read is a root: the diff is the same either way.
  async parentless(ctx, oid) {
    const out = await ctx.run(['cat-file', 'commit', oid], ctx.root);
    if (out.timedOut) throw new ChangesError('timeout', 'Git took too long to read that commit.', 504);
    if (!out.ok) return 'root';
    const header = out.stdout.split('\n\n')[0];
    return /^parent [0-9a-f]{40,64}$/m.test(header) ? 'shallow' : 'root';
  }

  // A file named on the command line, as a POSIX path relative to the repository root. Only its folder is resolved
  // (a link inside the repository stays itself); a path that leaves the root is refused. The answer is only a hint
  // the browser matches against its own changed-file list: nothing is read here.
  // `file` is the CLI's absolute path; `typed` what was typed. A relative path that names nothing from the CLI's folder
  // (or lands outside the repository) is tried once more from the repository root: `sub/x.txt` typed inside `sub/`.
  // Every filesystem call is held to one ceiling, so a dead mount cannot keep a run() slot.
  async repoRelative(ctx, file, typed = '') {
    const ceiling = this.ceiling();
    const bounded = (promise) => ceiling.bound(promise).catch((error) => { if (error && error.code === 'slow_disk') throw error; return null; });
    const root = (await bounded(fsp.realpath(ctx.root))) || ctx.root;
    const inside = async (abs) => {
      const parent = await bounded(fsp.realpath(dirname(abs)));
      const rel = relative(root, parent ? join(parent, basename(abs)) : abs);
      return !rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ? null : rel;
    };
    const exists = async (abs) => !!(await bounded(fsp.lstat(abs)));
    let rel = await inside(file);
    if (typed && !isAbsolute(typed) && cleanRelative(typed.split(sep).join('/')) && (!rel || !(await exists(file)))) {
      const fromRoot = join(root, typed);
      const alt = await exists(fromRoot) ? await inside(fromRoot) : null;
      if (alt) rel = alt;
    }
    if (!rel) throw new ChangesError('bad_file', 'That file is not inside the repository.', 400);
    return rel.split(sep).join('/');
  }
}

const cap = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
// How many browsers the broadcast reaches: the same test as server.broadcast's.
const deliveries = (server) => [...(server.clients || [])].filter((client) => client.forkTransport || client.readyState === 1).length;

function badOpen(message, code = 'invalid_request') { return new ChangesError(code, message, 400); }
function absolutePath(value, name) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !isAbsolute(value)) throw badOpen(`${name} must be an absolute path.`);
  return value;
}
// A revision from the command line: a ref name, an abbreviated or full id, `HEAD~2`, `v1.0^`. Not an option, not a
// path (`:`), not a message search (`^{/`), not a reflog entry (`@{`), not a range, no whitespace or control bytes.
function revisionArg(value, name) {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('-') || value.includes(':') || value.includes('^{/') || value.includes('@{') || value.includes('..') || /[\s\x00-\x1f\x7f]/.test(value)) {
    throw badOpen(`Invalid ${name}: use a branch, tag or commit id.`, 'bad_revision');
  }
  return value;
}
// The body of POST /open: known keys only, one mode (live, --commit or --range), every value typed and bounded.
function parseOpen(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badOpen('Send a JSON object.');
  for (const key of Object.keys(body)) if (!OPEN_KEYS.has(key)) throw badOpen(`Unknown field: ${key.slice(0, 40)}.`, 'unknown_key');
  const { sessionId } = body;
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200 || sessionId.includes('\0')) throw badOpen('A sessionId is required.');
  const o = { sessionId, cwd: absolutePath(body.cwd, 'cwd'), repo: '', file: '', split: false, mode: 'live', scope: '', base: '' };
  if (body.repo !== undefined) o.repo = absolutePath(body.repo, 'repo');
  if (body.file !== undefined) {
    o.file = absolutePath(body.file, 'file');
    // The CLI makes --file absolute against its own folder; below that folder, this is what was typed.
    if (o.file.startsWith(o.cwd.endsWith(sep) ? o.cwd : o.cwd + sep)) o.fileTyped = relative(o.cwd, o.file);
  }
  if (body.split !== undefined && typeof body.split !== 'boolean') throw badOpen('split must be true or false.');
  o.split = body.split === true;
  const live = body.scope !== undefined || body.base !== undefined;
  if ([live, body.commit !== undefined, body.range !== undefined].filter(Boolean).length > 1) throw badOpen('Use one of --scope/--base, --commit or --range.', 'conflicting_options');
  if (body.commit !== undefined) { o.mode = 'commit'; o.commit = revisionArg(body.commit, 'commit'); }
  else if (body.range !== undefined) {
    const match = typeof body.range === 'string' && body.range.length <= 403 ? RANGE.exec(body.range) : null;
    if (!match) throw badOpen('A range is <a>..<b> or <a>...<b>.', 'bad_revision');
    o.mode = 'range'; o.left = revisionArg(match[1], 'range start'); o.dots = match[2]; o.right = revisionArg(match[3], 'range end');
  } else {
    if (body.scope !== undefined && !SCOPES.includes(body.scope)) throw badOpen(`scope must be one of ${SCOPES.join(', ')}.`, 'bad_scope');
    o.scope = body.scope || (body.base !== undefined ? 'branch' : '');
    if (body.base !== undefined) {
      if (o.scope !== 'branch') throw badOpen('--base applies to the branch scope only.', 'conflicting_options');
      if (typeof body.base !== 'string' || !body.base || body.base.length > 200 || !git.isValidRefName(body.base)) throw badOpen('Invalid base.', 'bad_base');
      o.base = body.base;
    }
  }
  return o;
}
const ctx_key = (root, path, sig) => root + '\0' + path + '\0' + sig;

const services = new WeakMap();
const serviceFor = (server) => { if (!services.has(server)) services.set(server, new Changes(server)); return services.get(server); };

const ROUTE = /^\/api\/changes\/(repos|info|summary|file)$/;
function sendError(res, sendJson, error) {
  if (!(error instanceof ChangesError)) console.error('[changes]', error && error.message);
  sendJson(res, error.status || 500, { ok: false, error: error.code || 'changes_failed', message: error instanceof ChangesError ? error.message : 'The changes could not be read.', ...(error.code === 'busy' ? { retry: true } : {}) });
}

// POST /api/changes/open is for the clideck command only. requireLocal admits this app's own page (same origin);
// this route also refuses anything a browser sends: an Origin header (every browser POST carries one) or any
// Sec-Fetch-Site value, `none` included. Then JSON only, 4 KiB at most.
async function handleOpen(server, req, res, { sendJson, readJson }) {
  if (!requireLocal(server, req, res)) return true;
  res.setHeader('Cache-Control', 'no-store');
  const refuse = (status, error, message) => { req.resume?.(); sendJson(res, status, { ok: false, error, message }); return true; };
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return refuse(403, 'cli_only', 'Only the clideck command can open the Changes view this way.');
  if (!/^application\/json\s*(?:;|$)/i.test(String(req.headers['content-type'] || ''))) return refuse(415, 'unsupported_media_type', 'Send application/json.');
  let body;
  try { body = await readJson(req, MAX_OPEN_BYTES); }
  catch (error) { return refuse(error && error.code === 'too_large' ? 413 : 400, error && error.code === 'too_large' ? 'too_large' : 'invalid_json', 'Send one small JSON object.'); }
  try { sendJson(res, 200, await serviceFor(server).open(body)); } catch (error) { sendError(res, sendJson, error); }
  return true;
}

async function handle(server, req, res, pathname, { sendJson, readJson }) {
  if (pathname === '/api/changes/open') return req.method === 'POST' ? handleOpen(server, req, res, { sendJson, readJson }) : false;
  const match = ROUTE.exec(pathname);
  if (!match || req.method !== 'GET') return false;
  if (!requireLocal(server, req, res)) return true;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const query = new URL(req.url, 'http://localhost').searchParams;
    sendJson(res, 200, await serviceFor(server)[match[1]](query));
  } catch (error) { sendError(res, sendJson, error); }
  return true;
}

module.exports = { handleInside, handle, Changes, ChangesError, parseStatus, parseRaw, parseCatFile, parseOpen, diffSpec, emptyTreeFor, readWorktree, statWorktree, cleanRelative, LIMITS, SCOPES };
