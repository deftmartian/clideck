'use strict';
// Fork: finds git repositories for the Changes view's repository chooser (src/fork/changes.js `repos`).
//
// Pure filesystem; no git runs here and nothing is read beyond a `.git` entry's type, a `.git` file's first 4 KiB
// and the first bytes of HEAD (for the branch name, display only). Whether a folder is a usable repository is
// decided later by `git rev-parse` through the hardened runner, exactly as for the session folder.
//
// Sources, merged and de-duplicated by real path (the first that names a path keeps it):
//   session  the repository that contains the session folder (nearest ancestor-or-self with a `.git` entry)
//   live     the same for the session process's live folder (/proc/<pid>/cwd or the recorded shell folder)
//   below    repositories under the scan root, a bounded breadth-first walk (src/fork/tree-walk.js)
//   nearby   when the session folder is itself a repository: its siblings (one readdir of the parent)
//   above    ancestors of the scan root that hold a `.git` entry
// Classification without git: `.git` directory = repository; `.git` file = `gitdir:` pointer, a linked
// worktree when the target holds `/worktrees/`, a submodule when it holds `/modules/`. A `.git` symlink is not
// trusted. Bare repositories (HEAD + objects + refs, no `.git`) are neither listed nor descended.
const { promises: fsp, constants } = require('fs');
const { join, dirname, resolve, isAbsolute } = require('path');
const { walk, readMountPoints } = require('./tree-walk');

const LIMITS = { maxDepth: 4, maxDirs: 4000, budgetMs: 2500, maxRepos: 200, maxSiblings: 500 };
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.terraform', '.cache']);
const WHERE_RANK = { session: 0, live: 1, below: 2, nearby: 3, above: 4 };
const MAX_ANCESTORS = 64;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

async function readHead(path, max) {
  let handle;
  try {
    handle = await fsp.open(path, READ_FLAGS);
    const info = await handle.stat();
    if (!info.isFile()) return '';
    const buffer = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buffer, 0, max, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch { return ''; }
  finally { if (handle) await handle.close().catch(() => {}); }
}

// { kind, gitDir } for a folder holding a `.git` entry, else null.
async function classify(dir) {
  let info;
  try { info = await fsp.lstat(join(dir, '.git')); } catch { return null; }
  if (info.isDirectory()) return { kind: 'repo', gitDir: join(dir, '.git') };
  if (!info.isFile()) return null;
  const match = /^gitdir:[ \t]*(.+?)[ \t]*(?:\r?\n|$)/.exec(await readHead(join(dir, '.git'), 4096));
  if (!match || match[1].includes('\0')) return null;
  const target = isAbsolute(match[1]) ? resolve(match[1]) : resolve(dir, match[1]);
  const text = target.replace(/\\/g, '/');
  return { kind: text.includes('/worktrees/') ? 'worktree' : text.includes('/modules/') ? 'submodule' : 'repo', gitDir: target };
}

// The checked-out branch for display only: a branch name or a short commit id, never anything else from the file.
async function readBranch(gitDir) {
  const text = (await readHead(join(gitDir, 'HEAD'), 512)).split('\n')[0].trim();
  const ref = /^ref: refs\/heads\/(.{1,200})$/.exec(text);
  // eslint-disable-next-line no-control-regex
  if (ref && !/[\x00-\x1f\x7f]/.test(ref[1])) return ref[1];
  const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.exec(text);
  return sha ? `detached at ${sha[0].slice(0, 7)}` : '';
}

// Last activity: the newer of the index and HEAD of the repository's own git directory.
async function activity(gitDir) {
  let newest = 0;
  for (const name of ['index', 'HEAD']) {
    try { newest = Math.max(newest, Math.floor((await fsp.stat(join(gitDir, name))).mtimeMs)); } catch {}
  }
  return newest;
}

async function describe(dir, info, where) {
  let real;
  try { real = await fsp.realpath(dir); } catch { return null; }
  return { path: real, kind: info.kind, branch: await readBranch(info.gitDir), active: await activity(info.gitDir), where };
}

// The nearest ancestor-or-self of `start` that holds a `.git` entry (or, with `all`, every one of them).
// An aborted signal ends the climb with what was found so far.
async function ancestors(start, all, signal) {
  const found = [];
  let dir = start;
  for (let i = 0; i < MAX_ANCESTORS; i++) {
    if (signal?.aborted) break;
    const info = await classify(dir);
    if (info) { found.push({ dir, info }); if (!all) break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

const realOrNull = (path) => (path ? fsp.realpath(path).catch(() => null) : null);
const isBare = (names, entries) => names.has('HEAD') && names.has('objects') && names.has('refs')
  && entries.some((e) => e.name === 'objects' && e.isDirectory()) && entries.some((e) => e.name === 'refs' && e.isDirectory());

// options: { root, home, live, siblings, limits, now, signal }
//   root      the scan root (real path of the session folder, or the folder the person chose); may be null
//   home      the session folder (real path); its repository is listed first
//   live      the session process's live folder (real path)
//   siblings  look at the session folder's siblings (only when scanning from the session folder)
// -> { repos, home, live, partial, scanned }  (home / live: real path of that repository or null)
async function discover(options = {}) {
  const limits = { ...LIMITS, ...(options.limits || {}) };
  // Other mounts are never entered (an NFS or autofs folder can hang the call that touches it): the walk skips
  // them itself, and the sibling pass below does the same with this table. Either way the answer is partial: the
  // picker says some repositories may be missing rather than hiding them silently.
  const mountPoints = options.mountPoints || readMountPoints();
  // A caller that gave up (src/fork/changes.js aborts at its ceiling) stops every pass below, not only the walk.
  const signal = options.signal || null;
  const found = new Map();
  let partial = false;
  const keep = (repo) => {
    if (!repo) return;
    const had = found.get(repo.path);
    if (!had || WHERE_RANK[repo.where] < WHERE_RANK[had.where]) found.set(repo.path, repo);
  };
  const nearestOf = async (start, where) => {
    const real = await realOrNull(start);
    if (!real) return null;
    const [first] = await ancestors(real, false, signal);
    const repo = first ? await describe(first.dir, first.info, where) : null;
    keep(repo);
    return repo ? repo.path : null;
  };
  const home = await nearestOf(options.home, 'session');
  const live = await nearestOf(options.live, 'live');

  let scanned = 0;
  if (options.root) {
    const below = [];
    const repoRels = new Set();
    // The depth horizon is the search's design, not a truncation, inside a repository's own source tree: only a
    // cut elsewhere (a folder that may hold more repositories) makes the answer partial.
    const insideRepo = (rel) => { for (let at = rel.lastIndexOf('/'); at > 0; at = rel.lastIndexOf('/', at - 1)) if (repoRels.has(rel.slice(0, at))) return true; return repoRels.has(''); };
    const result = await walk(options.root, {
      maxDepth: limits.maxDepth, maxDirs: limits.maxDirs, budgetMs: limits.budgetMs, now: options.now, signal,
      followRootLinks: true, mountPoints, skipDir: (name, rel, depth) => SKIP.has(name) || (depth > limits.maxDepth && insideRepo(rel)),
      visit: async (dir, entries) => {
        const names = new Set(entries.map((e) => e.name));
        if (names.has('.git')) {
          repoRels.add(dir.rel);
          const info = await classify(dir.path);
          const repo = info && await describe(dir.path, info, 'below');
          if (repo) { below.push(repo); keep(repo); if (below.length > limits.maxRepos) return 'stop'; }
        } else if (isBare(names, entries)) return 'prune';
        return undefined;
      },
    });
    scanned = result.dirs;
    // A skipped mount (a folder below, or a root link into one) may hold repositories that are not listed.
    if (!result.complete || result.mounts > 0) partial = true;

    if (options.siblings && options.home && !signal?.aborted) {
      const mine = await realOrNull(options.home);
      const self = mine && !signal?.aborted && await classify(mine);
      if (self) {
        let children = [];
        try { children = await fsp.readdir(dirname(mine), { withFileTypes: true }); } catch {}
        if (children.length > limits.maxSiblings) { partial = true; children.length = limits.maxSiblings; }
        for (const child of children) {
          if (signal?.aborted) break;
          if (!child.isDirectory() || SKIP.has(child.name)) continue;
          const path = join(dirname(mine), child.name);
          if (path === mine) continue;
          if (mountPoints.has(path)) { partial = true; continue; }
          const info = await classify(path);
          if (info) keep(await describe(path, info, 'nearby'));
        }
      }
    }
    for (const above of await ancestors(dirname(options.root), true, signal)) {
      if (signal?.aborted) break;
      keep(await describe(above.dir, above.info, 'above'));
    }
  }
  if (signal?.aborted) partial = true;

  const repos = [...found.values()].sort((a, b) => {
    const rank = (r) => (r.path === home ? 0 : r.path === live ? 1 : 2);
    return rank(a) - rank(b) || b.active - a.active || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  });
  if (repos.length > limits.maxRepos) { partial = true; repos.length = limits.maxRepos; }
  return { repos, home, live, partial, scanned };
}

module.exports = { discover, classify, readBranch, LIMITS, SKIP };
