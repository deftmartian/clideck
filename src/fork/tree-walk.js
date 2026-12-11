'use strict';
// Fork: a bounded breadth-first directory walker shared by the Changes view's repository discovery
// (src/fork/repo-discovery.js) and the Files dock's name search (src/fork/file-search.js).
//
// Guarantees:
//   - one filesystem call at a time, each raced against the deadline and the abort signal: a call that
//     does not come back in time (a hung NFS or sshfs mount) is abandoned and the walk ends, so the
//     caller's slot is freed; the abandoned call still holds one libuv thread until the kernel answers;
//   - other mounts are not entered: a directory that is a mount point (read once from
//     /proc/self/mountinfo, so an autofs trigger is never touched) is skipped and counted in `mounts`,
//     unless `crossMounts` is set; the root itself may be a mount point;
//   - directory symlinks are never descended, except (when `followRootLinks` is set) the direct children
//     of the root, de-duplicated by realpath (the root included), so a link loop cannot recurse, and never
//     when they lead back inside a walked portion of the root (that folder is walked under its own name; a
//     link into a `skipDir` subtree is still followed); a root link whose target lies on another mount than
//     the root (the mount point itself or any folder inside it) is skipped and counted in `mounts`. The link
//     is first read with readlink(), which touches only the link itself (on the root's mount); its target,
//     resolved lexically from the root, is checked against the mount table before realpath() or stat() go
//     anywhere near it. A target that only reaches another mount through a further link on the way is caught
//     by the same check after realpath(), still before stat();
//   - `maxDepth`, `maxDirs`, `budgetMs` and an AbortSignal bound the work; reaching any of them ends the
//     walk with `complete: false` and names the reason.
//
// visit(dir, entries) is called once per opened directory, in breadth-first order:
//   dir = { path, rel, depth }  (rel is '' for the root and uses '/' separators)
//   entries = fs.Dirent[] from readdir(withFileTypes)
// It may return (or resolve to) 'stop' to end the walk, or 'prune' to not descend into this directory's
// children. Anything else continues.
const { promises: fsp, readFileSync } = require('fs');
const { join, resolve, sep } = require('path');

// Mount points from /proc/self/mountinfo (field 5, octal escapes decoded). Empty where procfs is absent.
function readMountPoints(file = '/proc/self/mountinfo') {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return new Set(); }
  const points = new Set();
  for (const line of text.split('\n')) {
    const field = line.split(' ')[4];
    if (field) points.add(field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
  }
  return points;
}

// The mount point that holds `path` (the longest mount path that is `path` or one of its ancestors), or null.
function mountOf(path, mounts) {
  let best = null;
  for (const m of mounts) {
    if ((path === m || path.startsWith(m === '/' ? '/' : m + '/')) && (best === null || m.length > best.length)) best = m;
  }
  return best;
}

// True when `real` sits inside the root and no ancestor on that path is excluded by `skipDir` (so the normal
// walk will visit it under its own name and following a root link to it would duplicate that subtree).
function insideWalkedRoot(real, rootPrefix, skipDir) {
  if (!real.startsWith(rootPrefix)) return false;
  const parts = real.slice(rootPrefix.length).split(sep);
  for (let i = 0; i < parts.length; i++) {
    if (skipDir(parts[i], parts.slice(0, i + 1).join('/'), i + 1)) return false;
  }
  return true;
}

const TIMED_OUT = Symbol('timed out');
const ABORTED = Symbol('aborted');
// Settles with the call's value, or with TIMED_OUT / ABORTED if the deadline or signal comes first.
function bounded(promise, msLeft, signal) {
  // An already-aborted signal never fires 'abort' again: answer now instead of waiting on the call.
  if (signal?.aborted) { promise.catch(() => {}); return Promise.resolve(ABORTED); }
  if (!Number.isFinite(msLeft) && !signal) return promise;
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => finish(() => resolve(ABORTED));
    const finish = (fn) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    if (Number.isFinite(msLeft)) { timer = setTimeout(() => finish(() => resolve(TIMED_OUT)), Math.max(0, msLeft)); timer.unref?.(); }
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
  });
}

async function walk(root, options = {}) {
  const {
    maxDepth = 24,
    maxDirs = Infinity,
    budgetMs = Infinity,
    now = Date.now,
    signal = null,
    followRootLinks = false,
    crossMounts = false,
    mountPoints = null,      // Set of absolute paths; defaults to this process's mount table
    skipDir = () => false,   // (name, rel, depth) => true to not descend; recorded in `skipped`
    visit = () => {},
  } = options;
  const deadline = now() + budgetMs;
  const result = { complete: true, reason: null, dirs: 0, unreadable: 0, mounts: 0, skipped: new Set() };
  const mounts = crossMounts ? null : (mountPoints || readMountPoints());
  const call = (promise) => bounded(promise, deadline - now(), signal);
  const end = reason => { result.complete = false; result.reason = reason; return result; };
  // The root counts as seen, so a root link back to it is not walked a second time one level down.
  const seenLinks = new Set([root]);
  // Resolved when the first root link needs them: the root's real path, the prefix of every path inside it and
  // the mount that holds it.
  let rootReal, rootPrefix, rootMount;
  const queue = [{ path: root, rel: '', depth: 0 }];
  for (let head = 0; head < queue.length; head++) {
    if (signal?.aborted) return end('aborted');
    if (now() > deadline) return end('time');
    if (result.dirs >= maxDirs) return end('dirs');
    const dir = queue[head];
    queue[head] = null; // let processed entries be collected on very large walks
    let entries;
    try { entries = await call(fsp.readdir(dir.path, { withFileTypes: true })); }
    catch { result.unreadable++; continue; }
    if (entries === TIMED_OUT) return end('time');
    if (entries === ABORTED) return end('aborted');
    result.dirs++;
    const verdict = await visit(dir, entries);
    if (verdict === 'stop') return end('stopped');
    if (verdict === 'prune') continue;
    const depth = dir.depth + 1;
    for (const entry of entries) {
      const name = entry.name;
      const rel = dir.rel ? `${dir.rel}/${name}` : name;
      let isDir = entry.isDirectory();
      let path = join(dir.path, name);
      if (!isDir && entry.isSymbolicLink() && followRootLinks && dir.depth === 0) {
        if (signal?.aborted) return end('aborted');
        if (now() > deadline) return end('time');
        try {
          if (rootReal === undefined) {
            const found = await call(fsp.realpath(root)).catch(() => null);
            if (found === TIMED_OUT) return end('time');
            if (found === ABORTED) return end('aborted');
            rootReal = found || root;
            seenLinks.add(rootReal);
            rootPrefix = rootReal === '/' ? '/' : rootReal + '/';
            rootMount = mounts ? mountOf(rootReal, mounts) : null;
          }
          // Never resolve or stat a link's target on another mount, even a folder deep inside one: realpath()
          // walks the target path, and on a dead mount that is the call that hangs. readlink() reads only the
          // link, which lives here, so the target's mount is known before anything touches it.
          if (mounts) {
            const target = await call(fsp.readlink(path));
            if (target === TIMED_OUT) return end('time');
            if (target === ABORTED) return end('aborted');
            // Relative targets resolve from the folder the link is in: the root, as the kernel sees it (real path).
            if (mountOf(resolve(rootReal, target), mounts) !== rootMount) { result.mounts++; continue; }
          }
          const real = await call(fsp.realpath(path));
          if (real === TIMED_OUT) return end('time');
          if (real === ABORTED) return end('aborted');
          // A folder inside the walked part of the root is visited under its own name; a link into a skipped
          // subtree (e.g. pkg -> node_modules/linked-pkg) is not reached there and is still followed once.
          if (seenLinks.has(real) || insideWalkedRoot(real, rootPrefix, skipDir)) continue;
          // The lexical target may still reach another mount through a further link on its way: check the real path.
          if (mounts && mountOf(real, mounts) !== rootMount) { result.mounts++; continue; }
          const info = await call(fsp.stat(real));
          if (info === TIMED_OUT) return end('time');
          if (info === ABORTED) return end('aborted');
          if (info.isDirectory()) { seenLinks.add(real); isDir = true; path = real; }
        } catch {}
      }
      if (!isDir) continue;
      if (skipDir(name, rel, depth)) { result.skipped.add(name); continue; }
      if (mounts?.has(path)) { result.mounts++; continue; }
      if (depth > maxDepth) { result.complete = false; result.reason ||= 'depth'; continue; }
      queue.push({ path, rel, depth });
    }
  }
  return result;
}

module.exports = { walk, readMountPoints, mountOf, bounded, TIMED_OUT, ABORTED };
