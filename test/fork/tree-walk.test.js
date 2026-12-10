'use strict';
// The bounded directory walker shared by repository discovery and file search (src/fork/tree-walk.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { walk } = require('../../src/fork/tree-walk');

function tree(t) {
  const root = mkdtempSync(join(tmpdir(), 'clideck-walk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['a/b/c/d', 'a/node_modules/x', 'e']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'a/b/f.txt'), '');
  return root;
}

test('breadth-first order, rel paths, skip list', async (t) => {
  const root = tree(t);
  const seen = [];
  const result = await walk(root, { skipDir: (name) => name === 'node_modules', visit: (dir) => { seen.push([dir.rel, dir.depth]); } });

  assert.deepEqual(seen.map(([rel]) => rel).sort(), ['', 'a', 'a/b', 'a/b/c', 'a/b/c/d', 'e']);
  assert.ok(seen.every(([, depth], i) => i === 0 || seen[i - 1][1] <= depth), 'depths never decrease');
  assert.equal(result.complete, true);
  assert.deepEqual([...result.skipped], ['node_modules']);
});

test('depth, directory, time and abort limits end the walk incomplete', async (t) => {
  const root = tree(t);
  assert.equal((await walk(root, { maxDepth: 2 })).reason, 'depth');
  const dirs = await walk(root, { maxDirs: 2 });
  assert.deepEqual([dirs.complete, dirs.reason, dirs.dirs], [false, 'dirs', 2]);
  let clock = 0;
  const timed = await walk(root, { budgetMs: 2, now: () => clock++ });
  assert.deepEqual([timed.complete, timed.reason], [false, 'time']);
  const controller = new AbortController(); controller.abort();
  assert.equal((await walk(root, { signal: controller.signal })).reason, 'aborted');
});

test('visit can prune or stop', async (t) => {
  const root = tree(t);
  const pruned = [];
  await walk(root, { visit: (dir) => { pruned.push(dir.rel); return dir.rel === 'a' ? 'prune' : undefined; } });
  assert.deepEqual(pruned.sort(), ['', 'a', 'e']);
  const stopped = await walk(root, { visit: () => 'stop' });
  assert.deepEqual([stopped.complete, stopped.reason, stopped.dirs], [false, 'stopped', 1]);
});

test('symlinked directories: never below the root, once each at the root, loops end', async (t) => {
  const root = tree(t);
  const outside = mkdtempSync(join(tmpdir(), 'clideck-walk-out-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'inner'));
  symlinkSync(outside, join(root, 'link1'));
  symlinkSync(outside, join(root, 'link2'));
  symlinkSync(root, join(root, 'a', 'loop'));
  const plain = [];
  await walk(root, { visit: (dir) => { plain.push(dir.rel); } });
  assert.ok(!plain.some((rel) => rel.startsWith('link') || rel.includes('loop')));
  const followed = [];
  const result = await walk(root, { followRootLinks: true, visit: (dir) => { followed.push(dir.rel); } });
  assert.equal(result.complete, true);
  assert.equal(followed.filter((rel) => /^link\d$/.test(rel)).length, 1, 'two links to one folder are walked once');
  assert.ok(followed.some((rel) => /^link\d\/inner$/.test(rel)));
  assert.ok(!followed.some((rel) => rel.includes('loop')));
});

test('an unreadable directory is counted and skipped', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = tree(t);
  const { chmodSync } = require('node:fs');
  chmodSync(join(root, 'e'), 0o000);
  let result;
  try { result = await walk(root); } finally { chmodSync(join(root, 'e'), 0o755); }
  assert.equal(result.unreadable, 1);
  assert.equal(result.complete, true);
});

test('a filesystem call that never returns ends the walk on time or on abort', async (t) => {
  const root = tree(t);
  const fsp = require('node:fs').promises;
  const real = fsp.readdir;
  fsp.readdir = (path, ...rest) => (path.endsWith('/e') ? new Promise(() => {}) : real.call(fsp, path, ...rest));
  t.after(() => { fsp.readdir = real; });
  const started = Date.now();
  const timed = await walk(root, { budgetMs: 150 });
  assert.deepEqual([timed.complete, timed.reason], [false, 'time']);
  assert.ok(Date.now() - started < 2000, 'the hung call is abandoned at the deadline');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const aborted = await walk(root, { signal: controller.signal });
  assert.deepEqual([aborted.complete, aborted.reason], [false, 'aborted']);
});

test('mount points below the root are not entered, root links into a mount are not followed', async (t) => {
  const root = tree(t);
  symlinkSync(join(root, 'e'), join(root, 'elink'));
  const { realpathSync } = require('node:fs');
  const mountPoints = new Set([realpathSync(join(root, 'a', 'b')), realpathSync(join(root, 'e')), realpathSync(root)]);
  const seen = [];
  const result = await walk(realpathSync(root), { mountPoints, followRootLinks: true, visit: (dir) => { seen.push(dir.rel); } });
  assert.deepEqual(seen.sort(), ['', 'a', 'a/node_modules', 'a/node_modules/x'], 'the root may itself be a mount point');
  assert.equal(result.mounts, 3, 'a/b, e and the link to e');
  const crossed = [];
  await walk(realpathSync(root), { mountPoints, crossMounts: true, visit: (dir) => { crossed.push(dir.rel); } });
  assert.ok(crossed.includes('a/b/c') && crossed.includes('e'));
});

test('mountOf: the longest mount path that is the path or one of its ancestors', () => {
  const { mountOf } = require('../../src/fork/tree-walk');
  const mounts = new Set(['/', '/mnt/nfs', '/mnt/nfs/team', '/home']);
  assert.equal(mountOf('/mnt/nfs/team/proj', mounts), '/mnt/nfs/team');
  assert.equal(mountOf('/mnt/nfs/other', mounts), '/mnt/nfs');
  assert.equal(mountOf('/mnt/nfs', mounts), '/mnt/nfs', 'a mount point is on its own mount');
  assert.equal(mountOf('/mnt/nfsx/a', mounts), '/', 'a name that only starts like a mount is not inside it');
  assert.equal(mountOf('/', mounts), '/');
  assert.equal(mountOf('/srv/x', new Set(['/mnt'])), null);
});

test('a root link into a folder inside another mount is skipped and counted, its target never stat()ed', async (t) => {
  const { realpathSync } = require('node:fs');
  const root = realpathSync(tree(t));
  const remote = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-walk-nfs-')));
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  mkdirSync(join(remote, 'team', 'proj', 'src'), { recursive: true });
  const local = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-walk-local-')));
  t.after(() => rmSync(local, { recursive: true, force: true }));
  mkdirSync(join(local, 'inner'));
  symlinkSync(join(remote, 'team', 'proj'), join(root, 'deep-link'));   // a folder inside the other mount, not its root
  symlinkSync(local, join(root, 'near-link'));                          // same mount as the root
  const fsp = require('node:fs').promises;
  const stat = fsp.stat, statted = [];
  fsp.stat = (path, ...rest) => { statted.push(String(path)); return stat.call(fsp, path, ...rest); };
  t.after(() => { fsp.stat = stat; });
  const seen = [];
  const result = await walk(root, { followRootLinks: true, mountPoints: new Set(['/', remote]), visit: (dir) => { seen.push(dir.rel); } });
  assert.equal(result.mounts, 1, 'the link into the other mount is counted');
  assert.ok(!seen.some((rel) => rel.startsWith('deep-link')), 'and not walked');
  assert.ok(!statted.some((path) => path.startsWith(remote)), 'nothing on the other mount is stat()ed');
  assert.ok(seen.includes('near-link') && seen.includes('near-link/inner'), 'a link on the root\'s own mount is still followed');
  assert.equal(result.complete, true);
});

test('a root link into another mount is skipped from readlink alone: realpath and stat never touch it (a dead mount)', async (t) => {
  const { realpathSync } = require('node:fs');
  const { relative } = require('node:path');
  const root = realpathSync(tree(t));
  const remote = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-walk-dead-')));
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  mkdirSync(join(remote, 'team', 'proj'), { recursive: true });
  const absLink = join(root, 'dead-abs');
  const relLink = join(root, 'dead-rel');
  symlinkSync(join(remote, 'team', 'proj'), absLink);
  symlinkSync(relative(root, join(remote, 'team', 'proj')), relLink);
  const fsp = require('node:fs').promises;
  const { realpath, stat } = fsp, touched = [];
  // Anything that resolves either link (and so walks into the dead mount) never answers.
  fsp.realpath = (path, ...rest) => { if (String(path) === absLink || String(path) === relLink) { touched.push(['realpath', path]); return new Promise(() => {}); } return realpath.call(fsp, path, ...rest); };
  fsp.stat = (path, ...rest) => { if (String(path) === absLink || String(path) === relLink || String(path).startsWith(remote)) { touched.push(['stat', path]); return new Promise(() => {}); } return stat.call(fsp, path, ...rest); };
  t.after(() => { fsp.realpath = realpath; fsp.stat = stat; });
  const seen = [];
  const outcome = await Promise.race([
    walk(root, { followRootLinks: true, mountPoints: new Set(['/', remote]), visit: (dir) => { seen.push(dir.rel); } }),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 1000).unref()),
  ]);
  assert.notEqual(outcome, 'hung', 'the walk does not wait on the dead mount');
  assert.deepEqual([outcome.complete, outcome.reason, outcome.mounts], [true, null, 2]);
  assert.deepEqual(touched, [], 'neither realpath nor stat was called on either link into the other mount');
  assert.ok(seen.includes('a') && seen.includes('e') && seen.includes('a/b/c/d'), 'its siblings are still walked');
  assert.ok(!seen.some((rel) => rel.startsWith('dead-')));
});

test('a chained root link that crosses a mount on its second hop is caught after realpath and never stat()ed', async (t) => {
  const { realpathSync } = require('node:fs');
  const root = realpathSync(tree(t));
  const local = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-walk-hop-')));
  const remote = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-walk-remote-')));
  t.after(() => { rmSync(local, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); });
  mkdirSync(join(remote, 'proj'), { recursive: true });
  symlinkSync(join(remote, 'proj'), join(local, 'mid'));        // second hop crosses onto `remote`
  symlinkSync(join(local, 'mid'), join(root, 'chained'));       // lexical target is on the root mount
  const fsp = require('node:fs').promises;
  const stat = fsp.stat, statted = [];
  fsp.stat = (path, ...rest) => { statted.push(String(path)); return stat.call(fsp, path, ...rest); };
  t.after(() => { fsp.stat = stat; });
  const seen = [];
  const result = await walk(root, { followRootLinks: true, mountPoints: new Set(['/', remote]), visit: (dir) => { seen.push(dir.rel); } });
  assert.equal(result.mounts, 1, 'post-realpath mount check catches the chained link');
  assert.ok(!seen.some((rel) => rel.startsWith('chained')));
  assert.ok(!statted.some((path) => path.startsWith(remote)), 'nothing on the remote mount is stat()ed');
  assert.equal(result.complete, true);
});

test('a root link into a skipped subtree is followed once, while a link into a walked folder is skipped', async (t) => {
  const { realpathSync } = require('node:fs');
  const root = realpathSync(tree(t));
  mkdirSync(join(root, 'a', 'node_modules', 'x', 'sub'), { recursive: true });
  symlinkSync(join(root, 'a', 'node_modules', 'x'), join(root, 'pkg1'));
  symlinkSync(join(root, 'a', 'node_modules', 'x'), join(root, 'pkg2'));
  symlinkSync(join(root, 'a', 'b'), join(root, 'b-alias'));
  symlinkSync('a', join(root, 'a-alias'));                                // relative, resolved from the root
  const seen = [];
  const result = await walk(root, {
    followRootLinks: true,
    mountPoints: new Set(['/']),
    skipDir: (name) => name === 'node_modules',
    visit: (dir) => { seen.push(dir.rel); },
  });
  assert.ok(!seen.some((rel) => rel.startsWith('b-alias') || rel.startsWith('a-alias')), 'walked folders are not repeated');
  assert.equal(seen.filter((rel) => rel.endsWith('c/d')).length, 1, 'the walked subtree is visited once');
  assert.equal(seen.filter((rel) => /^pkg\d$/.test(rel)).length, 1, 'the link into a skipped subtree is followed once');
  assert.ok(seen.some((rel) => /^pkg\d\/sub$/.test(rel)), 'and its children are visited');
  assert.deepEqual([result.complete, result.mounts], [true, 0]);
});

test('a root link back to the root (even through another name for it) does not walk the root twice', async (t) => {
  const { realpathSync } = require('node:fs');
  const root = realpathSync(tree(t));
  symlinkSync(root, join(root, 'self'));
  const alias = join(mkdtempSync(join(tmpdir(), 'clideck-walk-alias-')), 'alias');
  t.after(() => rmSync(join(alias, '..'), { recursive: true, force: true }));
  symlinkSync(root, alias);
  for (const start of [root, alias]) {
    const seen = [];
    const result = await walk(start, { followRootLinks: true, mountPoints: new Set(), visit: (dir) => { seen.push(dir.rel); } });
    assert.equal(seen.filter((rel) => rel === '').length, 1, start);
    assert.ok(!seen.some((rel) => rel === 'self' || rel.startsWith('self/')), `${start}: the root is visited once, not again as self`);
    assert.equal(seen.filter((rel) => rel === 'a/b/c/d').length, 1);
    assert.equal(result.complete, true);
  }
});

test('a signal that is already aborted when a call starts ends the walk instead of waiting on the call', async (t) => {
  const root = tree(t);
  const fsp = require('node:fs').promises;
  const readdir = fsp.readdir;
  fsp.readdir = () => new Promise(() => {});    // every listing hangs; no deadline (budget is Infinity)
  t.after(() => { fsp.readdir = readdir; });
  const controller = new AbortController();
  // Clock reads: 1 sets the deadline, 2 is the loop's time check (after its signal check), 3 the call's time left.
  // Aborting at 2 means the call starts with an aborted signal, whose 'abort' event has fired and never fires again.
  let reads = 0;
  const now = () => { if (++reads === 2) controller.abort(); return Date.now(); };
  const outcome = await Promise.race([
    walk(root, { signal: controller.signal, now }),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 1000).unref()),
  ]);
  assert.notEqual(outcome, 'hung');
  assert.deepEqual([outcome.complete, outcome.reason, outcome.dirs], [false, 'aborted', 0]);
});

test('maxDepth is inclusive: a folder at exactly maxDepth is visited, one level more marks the walk depth-limited', async (t) => {
  const root = tree(t);                                       // a/b/c/d is at depth 4
  const at4 = [];
  const four = await walk(root, { maxDepth: 4, visit: (dir) => { at4.push(dir.rel); } });
  assert.ok(at4.includes('a/b/c/d'));
  assert.deepEqual([four.complete, four.reason], [true, null]);
  const at3 = [];
  const three = await walk(root, { maxDepth: 3, visit: (dir) => { at3.push(dir.rel); } });
  assert.ok(at3.includes('a/b/c') && !at3.includes('a/b/c/d'));
  assert.deepEqual([three.complete, three.reason], [false, 'depth']);
});

test('readMountPoints decodes octal escapes and tolerates a missing file', () => {
  const { readMountPoints } = require('../../src/fork/tree-walk');
  const { writeFileSync: write, mkdtempSync: temp } = require('node:fs');
  const dir = temp(join(tmpdir(), 'clideck-mounts-'));
  const file = join(dir, 'mountinfo');
  write(file, '36 35 98:0 / /mnt/my\\040media rw,noatime master:1 - nfs4 host:/x rw\n37 35 0:1 / / rw - ext4 /dev/a rw\n');
  assert.deepEqual([...readMountPoints(file)].sort(), ['/', '/mnt/my media']);
  assert.equal(readMountPoints(join(dir, 'missing')).size, 0);
  rmSync(dir, { recursive: true, force: true });
});
