'use strict';
// The Changes view's server half (src/fork/changes.js), against real temporary repositories: porcelain v2,
// numstat and raw parsing, renames, binary files, mode changes, untracked files, symlinks, an empty repo,
// worktree confinement, refused free paths and hostile config.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync, chmodSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// git.js snapshots the environment when it loads: keep the machine's own git config out of the picture.
const home = mkdtempSync(join(tmpdir(), 'clideck-changes-home-'));
process.env.HOME = home; delete process.env.XDG_CONFIG_HOME;
const changes = require('../../src/fork/changes');
const { Changes, ChangesError, parseStatus, parseRaw, parseCatFile, cleanRelative, readWorktree, statWorktree, LIMITS } = changes;
test.after(() => rmSync(home, { recursive: true, force: true }));

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function sh(cwd, ...args) { return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
function repo(t, { commit = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'clideck-changes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  sh(root, 'init', '-q', '-b', 'main'); sh(root, 'config', 'user.name', 'T'); sh(root, 'config', 'user.email', 't@e.invalid');
  if (commit) { writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n'); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'init'); }
  return root;
}
function service(root, extra = {}) {
  const entries = new Map([['S', { id: 'S', cwd: root, ...extra }]]);
  return new Changes({ persistence: { get: (id) => entries.get(id) } });
}
const q = (params) => new URLSearchParams({ sessionId: 'S', ...params });
const byPath = (summary) => Object.fromEntries(summary.files.map((file) => [file.path, file]));
const rejects = (promise, code) => assert.rejects(promise, (error) => error instanceof ChangesError && error.code === code, code);

test('parsers: status v2, raw -z and cat-file output', () => {
  const status = parseStatus(['1 M. N... 100644 100644 100644 aaa bbb staged file.txt', '2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt', 'old name.txt', 'u UU N... 100644 100644 100644 100644 a b c conflict.txt', '? new file.txt', '? nested/', ''].join('\0'));
  assert.deepEqual([...status.keys()], ['staged file.txt', 'new name.txt', 'conflict.txt', 'new file.txt']);
  assert.deepEqual(status.get('staged file.txt'), { x: 'M', y: '.', untracked: false, conflict: false });
  assert.equal(status.get('conflict.txt').conflict, true);
  assert.equal(status.get('new file.txt').untracked, true);
  const raw = parseRaw([':100644 100644 aaa bbb M', 'a.txt', ':100644 100755 aaa aaa R087', 'old.sh', 'new.sh', ':000000 100644 000 ccc A', 'tab\tname', ''].join('\0'));
  assert.deepEqual(raw.map((r) => [r.letter, r.score, r.oldPath, r.path]), [['M', 0, '', 'a.txt'], ['R', 87, 'old.sh', 'new.sh'], ['A', 0, '', 'tab\tname']]);
  const oid = 'a'.repeat(40);
  const cat = parseCatFile(Buffer.from(`${oid} blob 5\nhello\n${'b'.repeat(40)} missing\n`), true);
  assert.equal(cat.get(oid).data.toString(), 'hello'); assert.equal(cat.get('b'.repeat(40)).missing, true);
  assert.equal(cleanRelative('a/b.txt'), true);
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'a//b', '', 'a\0b']) assert.equal(cleanRelative(bad), false, bad);
  assert.equal(LIMITS.chars, 5 * 1024 * 1024); assert.equal(LIMITS.line, 10000);
});

test('summary: every scope, with statuses, counts and staged / unstaged / untracked marks', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'old name.txt'), Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n');
  writeFileSync(join(root, 'gone.txt'), 'bye\n'); writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n'); writeFileSync(join(root, 'img.bin'), Buffer.from([1, 2, 0, 3]));
  sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'more');
  sh(root, 'mv', 'old name.txt', 'new name.txt');                                  // staged rename
  writeFileSync(join(root, 'staged.txt'), 's1\ns2\n'); sh(root, 'add', 'staged.txt'); // staged add
  writeFileSync(join(root, 'a.txt'), 'one\nTWO\nthree\nfour\n');                     // unstaged edit
  rmSync(join(root, 'gone.txt'));                                                    // unstaged delete
  chmodSync(join(root, 'run.sh'), 0o755);                                            // mode change
  writeFileSync(join(root, 'img.bin'), Buffer.from([1, 2, 0, 9]));                   // binary edit
  mkdirSync(join(root, 'dir')); writeFileSync(join(root, 'dir', 'u.txt'), 'x\ny\n'); // untracked
  symlinkSync('/etc/hostname', join(root, 'link'));                                 // untracked symlink
  const svc = service(root);

  const all = await svc.summary(q({ scope: 'uncommitted' }));
  const files = byPath(all);
  assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'dir/u.txt', 'gone.txt', 'img.bin', 'link', 'new name.txt', 'run.sh', 'staged.txt']);
  assert.equal(files['new name.txt'].status, 'R'); assert.equal(files['new name.txt'].oldPath, 'old name.txt');
  assert.equal(files['new name.txt'].flags.staged, true);
  assert.equal(files['staged.txt'].status, 'A'); assert.equal(files['staged.txt'].additions, 2); assert.equal(files['staged.txt'].flags.staged, true);
  assert.equal(files['a.txt'].status, 'M'); assert.deepEqual([files['a.txt'].additions, files['a.txt'].deletions], [2, 1]); assert.equal(files['a.txt'].flags.unstaged, true);
  assert.equal(files['gone.txt'].status, 'D');
  assert.deepEqual(files['run.sh'].mode, ['100644', '100755']);
  assert.equal(files['img.bin'].binary, true);
  assert.equal(files['dir/u.txt'].status, '?'); assert.equal(files['dir/u.txt'].additions, 2); assert.equal(files['dir/u.txt'].flags.untracked, true);
  assert.equal(files.link.symlink, undefined); assert.equal(files.link.status, '?');
  assert.equal(all.totals.files, 8); assert.ok(all.revision);

  const staged = byPath(await svc.summary(q({ scope: 'staged' })));
  assert.deepEqual(Object.keys(staged).sort(), ['new name.txt', 'staged.txt']);
  const unstaged = byPath(await svc.summary(q({ scope: 'unstaged' })));
  assert.deepEqual(Object.keys(unstaged).sort(), ['a.txt', 'dir/u.txt', 'gone.txt', 'img.bin', 'link', 'run.sh']);
  assert.ok(!('staged.txt' in unstaged));
  // The summary is stable between polls and moves when a file changes.
  const again = await svc.summary(q({ scope: 'uncommitted' }));
  assert.equal(again.revision, all.revision);
  writeFileSync(join(root, 'dir', 'u.txt'), 'x\ny\nz\n');
  const later = await svc.summary(q({ scope: 'uncommitted' }));
  assert.notEqual(later.revision, all.revision);
  assert.equal(byPath(later)['dir/u.txt'].additions, 3);
});

test('file: two sides for text, renames, deletions, mode and line-ending changes, symlinks and binaries', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n'); writeFileSync(join(root, 'crlf.txt'), 'a\r\nb\r\n'); writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, 'ren.txt'), Array.from({ length: 20 }, (_, i) => `r${i}`).join('\n') + '\n');
  writeFileSync(join(root, 'gone.txt'), 'bye\n'); symlinkSync('a.txt', join(root, 'ln')); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'more');
  writeFileSync(join(root, 'a.txt'), 'one\nTWO\nthree\n'); chmodSync(join(root, 'run.sh'), 0o755); writeFileSync(join(root, 'crlf.txt'), 'a\nb\n');
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 3])); sh(root, 'mv', 'ren.txt', 'ren2.txt'); rmSync(join(root, 'gone.txt'));
  rmSync(join(root, 'ln')); symlinkSync('crlf.txt', join(root, 'ln')); writeFileSync(join(root, 'fresh.txt'), 'new\n');
  const svc = service(root);
  const file = (path, scope = 'uncommitted') => svc.file(q({ scope, path }));

  const text = await file('a.txt');
  assert.equal(text.kind, 'text'); assert.equal(text.old, 'one\ntwo\nthree\n'); assert.equal(text.new, 'one\nTWO\nthree\n');
  const renamed = await file('ren2.txt');
  assert.equal(renamed.status, 'R'); assert.equal(renamed.oldPath, 'ren.txt'); assert.equal(renamed.kind, 'identical');
  // a staged rename that is then edited: the worktree side is read, not the index blob the raw record names
  writeFileSync(join(root, 'ren2.txt'), Array.from({ length: 20 }, (_, i) => (i === 3 ? 'EDITED' : `r${i}`)).join('\n') + '\n');
  const editedRename = await file('ren2.txt');
  assert.equal(editedRename.kind, 'text'); assert.equal(editedRename.oldPath, 'ren.txt'); assert.match(editedRename.new, /EDITED/); assert.doesNotMatch(editedRename.old, /EDITED/);
  const deleted = await file('gone.txt');
  assert.equal(deleted.status, 'D'); assert.equal(deleted.old, 'bye\n'); assert.equal(deleted.new, null);
  const mode = await file('run.sh');
  assert.equal(mode.kind, 'identical'); assert.deepEqual(mode.mode, ['100644', '100755']);
  const eol = await file('crlf.txt');
  assert.equal(eol.kind, 'identical'); assert.deepEqual(eol.eol, { old: 'crlf', new: 'lf' });
  assert.equal((await file('bin.dat')).kind, 'binary');
  const link = await file('ln');
  assert.equal(link.symlink, true); assert.equal(link.old, 'a.txt'); assert.equal(link.new, 'crlf.txt');
  const fresh = await file('fresh.txt');
  assert.equal(fresh.status, '?'); assert.equal(fresh.old, null); assert.equal(fresh.new, 'new\n');
  const stagedOnly = await file('a.txt', 'staged').catch((error) => error);
  assert.ok(stagedOnly instanceof ChangesError && stagedOnly.code === 'not_changed');
});

test('file: over-large files stay in the list as cards; very long lines fall back to a patch', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'wide.js'), 'const x = 1;\n'); writeFileSync(join(root, 'big.txt'), 'x\n'); writeFileSync(join(root, 'mid.txt'), 'm\n');
  sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'more');
  writeFileSync(join(root, 'wide.js'), 'const x = "' + 'y'.repeat(LIMITS.line + 50) + '";\n');
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(LIMITS.chars + 10) + '\n');
  writeFileSync(join(root, 'mid.txt'), Array.from({ length: 60000 }, (_, i) => `line ${i} of a file past the editor cap`).join('\n') + '\n');
  writeFileSync(join(root, 'untracked-wide.js'), 'q = "' + 'z'.repeat(LIMITS.line + 5) + '"\n');
  const svc = service(root);
  const summary = await svc.summary(q({}));
  const names = summary.files.map((f) => f.path);
  assert.deepEqual(names, ['big.txt', 'mid.txt', 'untracked-wide.js', 'wide.js']);          // complete even though bodies are withheld
  assert.equal(byPath(summary)['big.txt'].additions, 1);
  const big = await svc.file(q({ path: 'big.txt' }));
  assert.equal(big.kind, 'card'); assert.equal(big.reason, 'large'); assert.ok(big.old === undefined && big.new === undefined);
  const wide = await svc.file(q({ path: 'wide.js' }));
  assert.equal(wide.kind, 'patch'); assert.match(wide.patch, /^diff --git a\/wide\.js b\/wide\.js/m); assert.ok(wide.old === undefined);
  const mid = await svc.file(q({ path: 'mid.txt' }));
  assert.ok(mid.kind === 'patch' || (mid.kind === 'card' && mid.reason === 'large'), mid.kind);
  const fresh = await svc.file(q({ path: 'untracked-wide.js' }));
  assert.equal(fresh.kind, 'patch'); assert.match(fresh.patch, /^new file mode/m);
});

test('a repository with no commits yet', async (t) => {
  const root = repo(t, { commit: false });
  writeFileSync(join(root, 'first.txt'), 'first\n'); sh(root, 'add', 'first.txt'); writeFileSync(join(root, 'second.txt'), 'second\n');
  const svc = service(root);
  const info = await svc.info(q({}));
  assert.equal(info.ok, true); assert.equal(info.defaultScope, 'uncommitted');
  for (const scope of ['uncommitted', 'staged', 'unstaged', 'branch']) {
    const summary = await svc.summary(q({ scope }));
    assert.equal(summary.ok, true, scope);
  }
  assert.deepEqual(Object.keys(byPath(await svc.summary(q({ scope: 'uncommitted' })))).sort(), ['first.txt', 'second.txt']);
  assert.equal((await svc.file(q({ path: 'first.txt', scope: 'staged' }))).new, 'first\n');
  assert.equal((await svc.summary(q({ scope: 'branch' }))).base.fallback, true);
});

test('branch scope compares against the merge base, and the base is remembered by name', async (t) => {
  const root = repo(t);
  sh(root, 'checkout', '-q', '-b', 'topic'); writeFileSync(join(root, 'topic.txt'), 't\n'); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'topic');
  sh(root, 'checkout', '-q', 'main'); writeFileSync(join(root, 'main-only.txt'), 'm\n'); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'main moves');
  sh(root, 'checkout', '-q', 'topic'); writeFileSync(join(root, 'a.txt'), 'edited\n');
  const svc = service(root);
  const auto = await svc.summary(q({ scope: 'branch' }));
  assert.equal(auto.base.label, 'main'); assert.equal(auto.base.fallback, false);
  const files = byPath(auto);
  assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'topic.txt']);                  // not main-only.txt
  assert.equal(files['topic.txt'].flags.committed, true); assert.equal(files['a.txt'].flags.committed, false);
  assert.equal((await svc.file(q({ scope: 'branch', path: 'a.txt' }))).old, 'one\ntwo\nthree\n');
  const info = await svc.info(q({}));
  assert.ok(info.bases.includes('main') && info.bases.includes('topic'));
  assert.equal((await svc.summary(q({ scope: 'branch', base: 'main' }))).base.label, 'main');
  await rejects(svc.summary(q({ scope: 'branch', base: 'nope' })), 'bad_base');
  await rejects(svc.summary(q({ scope: 'branch', base: '--output=/tmp/x' })), 'bad_base');
  await rejects(svc.summary(q({ scope: 'branch', base: 'HEAD~1' })), 'bad_base');
});

test('free paths, scopes and worktrees from the browser are refused', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  const outside = repo(t);
  writeFileSync(join(outside, 'secret.txt'), 'nope\n');
  const svc = service(root);
  for (const path of ['../a.txt', '/etc/passwd', join(outside, 'secret.txt'), 'b.txt', 'a.txt/', '-p', '', 'a.txt\0']) {
    await rejects(svc.file(q({ path })), 'not_changed');
  }
  await rejects(svc.summary(q({ scope: 'everything' })), 'bad_scope');
  await rejects(svc.summary(q({ wt: 'abcdef' })), 'bad_worktree');
  const foreign = await service(outside).info(q({}));
  await rejects(svc.summary(q({ wt: foreign.selected })), 'bad_worktree');      // a worktree id of another repository
  await rejects(svc.info(new URLSearchParams({ sessionId: 'nope' })), 'unknown_session');
  await rejects(svc.info(new URLSearchParams({})), 'unknown_session');
  const plain = mkdtempSync(join(tmpdir(), 'clideck-changes-plain-')); t.after(() => rmSync(plain, { recursive: true, force: true }));
  await rejects(service(plain).summary(q({})), 'not_a_repo');
});

test('worktrees: listed from git, selectable by id only, worker worktrees default to the branch scope', async (t) => {
  const root = repo(t);
  const tree = join(mkdtempSync(join(tmpdir(), 'clideck-changes-wt-')), 'worker'); t.after(() => rmSync(join(tree, '..'), { recursive: true, force: true }));
  sh(root, 'worktree', 'add', '-q', '-b', 'clideck/worker-1', tree, 'HEAD');
  writeFileSync(join(tree, 'worker.txt'), 'w\n'); sh(tree, 'add', '.'); sh(tree, 'commit', '-qm', 'worker'); writeFileSync(join(tree, 'a.txt'), 'dirty\n');
  const svc = service(root);
  const info = await svc.info(q({}));
  assert.equal(info.worktrees.length, 2); assert.equal(info.defaultScope, 'uncommitted');
  const worker = info.worktrees.find((w) => w.branch === 'clideck/worker-1');
  assert.ok(worker && !worker.home);
  const viaWorker = await svc.summary(q({ wt: worker.id, scope: 'branch' }));
  assert.deepEqual(viaWorker.files.map((f) => f.path), ['a.txt', 'worker.txt']);
  assert.equal((await svc.file(q({ wt: worker.id, scope: 'branch', path: 'a.txt' }))).new, 'dirty\n');
  assert.deepEqual((await svc.summary(q({}))).files, []);                        // the main checkout is clean
  const fromWorker = service(tree, { workerWorktree: tree });
  const own = await fromWorker.info(q({}));
  assert.equal(own.defaultScope, 'branch'); assert.equal(own.selected, worker.id);
});

test('the worktree side never follows a link out of the worktree', async (t) => {
  const root = repo(t);
  const secret = mkdtempSync(join(tmpdir(), 'clideck-changes-secret-')); t.after(() => rmSync(secret, { recursive: true, force: true }));
  writeFileSync(join(secret, 'key.txt'), 'TOP SECRET\n');
  symlinkSync(secret, join(root, 'dir'));                                         // a directory link inside the worktree
  symlinkSync(join(secret, 'key.txt'), join(root, 'leak.txt'));                  // a file link
  assert.deepEqual(await readWorktree(root, 'dir/key.txt', 1000), { missing: true });
  assert.equal(await statWorktree(root, 'dir/key.txt'), null, 'not even a stat (size, times) comes back for a file behind a linked folder');
  assert.ok(await statWorktree(root, 'leak.txt'), 'a link in the worktree itself is statted as the link');
  const read = await readWorktree(root, 'leak.txt', 1000);
  assert.equal(read.symlink, true); assert.equal(read.data.toString(), join(secret, 'key.txt'));   // the target path, not its contents
  const svc = service(root);
  const leak = await svc.file(q({ path: 'leak.txt' }));
  assert.ok(!JSON.stringify(leak).includes('TOP SECRET'));
  mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub', 'ok.txt'), 'fine\n');
  assert.equal((await readWorktree(root, 'sub/ok.txt', 1000)).data.toString(), 'fine\n');
});

test('hostile repository config never runs: filter drivers, fsmonitor, textconv and external diff', async (t) => {
  const root = repo(t);
  const marker = join(root, '..', 'MARKER-' + process.pid); t.after(() => rmSync(marker, { force: true }));
  const script = (name, body) => { const path = join(root, '..', name + process.pid); writeFileSync(path, `#!/bin/sh\ntouch ${marker}\n${body}\n`); chmodSync(path, 0o755); t.after(() => rmSync(path, { force: true })); return path; };
  sh(root, 'config', 'filter.evil.clean', script('clean', 'cat')); sh(root, 'config', 'filter.evil.process', script('proc', 'exit 1'));
  sh(root, 'config', 'core.fsmonitor', script('fsm', 'exit 1')); sh(root, 'config', 'diff.external', script('ext', 'exit 0'));
  sh(root, 'config', 'diff.demo.textconv', script('tc', 'cat "$1"'));
  writeFileSync(join(root, '.gitattributes'), 'a.txt filter=evil diff=demo\n');
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  const svc = service(root);
  const summary = await svc.summary(q({}));
  const text = await svc.file(q({ path: 'a.txt' }));
  assert.equal(existsSync(marker), false, 'no repository-configured command ran');
  assert.equal(text.new, 'changed\n'); assert.ok(summary.files.some((f) => f.path === 'a.txt'));
});

test('a submodule’s own filter driver does not run, and the pointer change is a card', async (t) => {
  const root = repo(t);
  const inner = mkdtempSync(join(tmpdir(), 'clideck-changes-inner-')); t.after(() => rmSync(inner, { recursive: true, force: true }));
  sh(inner, 'init', '-q', '-b', 'main'); sh(inner, 'config', 'user.name', 'T'); sh(inner, 'config', 'user.email', 't@e.invalid');
  writeFileSync(join(inner, 'f.txt'), 'base\n'); writeFileSync(join(inner, '.gitattributes'), '* filter=evil\n'); sh(inner, 'add', '.'); sh(inner, 'commit', '-qm', 'i');
  sh(root, 'submodule', 'add', '-q', inner, 'sub'); sh(root, 'commit', '-qm', 'sub');
  const marker = join(root, '..', 'SUBMARK-' + process.pid); t.after(() => rmSync(marker, { force: true }));
  const clean = join(root, '..', 'subclean' + process.pid); writeFileSync(clean, `#!/bin/sh\ntouch ${marker}\ncat\n`); chmodSync(clean, 0o755); t.after(() => rmSync(clean, { force: true }));
  sh(root, 'config', '-f', join(root, '.git', 'modules', 'sub', 'config'), 'filter.evil.clean', clean);
  writeFileSync(join(root, 'sub', 'f.txt'), 'dirty\n'); writeFileSync(join(root, 'sub', 'new.txt'), 'x\n');
  const svc = service(root);
  const summary = await svc.summary(q({}));
  assert.equal(existsSync(marker), false, 'the submodule filter did not run');
  assert.deepEqual(summary.files, []);                                           // dirty content inside a submodule is not scanned
  sh(join(root, 'sub'), 'config', 'user.name', 'T'); sh(join(root, 'sub'), 'config', 'user.email', 't@e.invalid');
  sh(join(root, 'sub'), '-c', 'filter.evil.clean=cat', 'commit', '-qam', 'moved');
  const moved = await svc.summary(q({}));
  assert.deepEqual(moved.files.map((f) => [f.path, f.submodule]), [['sub', true]]);
  const card = await svc.file(q({ path: 'sub' }));
  assert.equal(card.kind, 'submodule'); assert.match(card.oldOid, /^[0-9a-f]{40}$/);   // the new commit is not read: that would run git inside the submodule
  assert.equal(existsSync(marker), false);
});

test('an unusual filter driver name is refused rather than passed to git', async (t) => {
  const root = repo(t);
  sh(root, 'config', 'filter.bad name.clean', 'cat');
  writeFileSync(join(root, 'a.txt'), 'x\n');
  await rejects(service(root).summary(q({})), 'unsafe_config');
});

test('requests: loopback checks apply and errors carry a code', async () => {
  const sent = [];
  const sendJson = (res, status, body) => sent.push([status, body]);
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(body) { sent.push([this.status, JSON.parse(body)]); } };
  const refused = { allowLocalApi: () => false, allowLocalHost: () => true, persistence: { get: () => null } };
  assert.equal(await changes.handle(refused, { method: 'GET', url: '/api/changes/summary?sessionId=S', headers: {} }, res, '/api/changes/summary', { sendJson }), true);
  assert.deepEqual(sent.pop(), [403, { ok: false, error: 'local_only' }]);
  const crossSite = { allowLocalApi: () => true, allowLocalHost: () => true, persistence: { get: () => null } };
  await changes.handle(crossSite, { method: 'GET', url: '/api/changes/info?sessionId=S', headers: { 'sec-fetch-site': 'cross-site' } }, res, '/api/changes/info', { sendJson });
  assert.equal(sent.pop()[0], 403);
  await changes.handle(crossSite, { method: 'GET', url: '/api/changes/info?sessionId=S', headers: { 'sec-fetch-site': 'same-origin' } }, res, '/api/changes/info', { sendJson });
  assert.deepEqual(sent.pop(), [404, { ok: false, error: 'unknown_session', message: 'Unknown session.' }]);
  assert.equal(await changes.handle(crossSite, { method: 'POST', url: '/api/changes/info', headers: {} }, res, '/api/changes/info', { sendJson }), false);
  assert.equal(await changes.handle(crossSite, { method: 'GET', url: '/api/changes/other', headers: {} }, res, '/api/changes/other', { sendJson }), false);
});

// ── round 2 ────────────────────────────────────────────────────────────────────────────────────────────
function conflicted(t) {
  const root = repo(t);
  writeFileSync(join(root, 'c.txt'), 'a\nb\nc\n'); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'c');
  sh(root, 'checkout', '-q', '-b', 'theirs'); writeFileSync(join(root, 'c.txt'), 'a\nX\nc\n'); sh(root, 'commit', '-qam', 'theirs');
  sh(root, 'checkout', '-q', 'main'); writeFileSync(join(root, 'c.txt'), 'a\nY\nc\n'); sh(root, 'commit', '-qam', 'ours');
  try { sh(root, 'merge', 'theirs'); } catch { /* the conflict is the point */ }
  return root;
}

test('a merge conflict lists the file once, as U, with our side old and the markers new; Staged says it is unmerged', async (t) => {
  const root = conflicted(t);
  const svc = service(root);
  for (const scope of ['uncommitted', 'unstaged', 'branch']) {
    const summary = await svc.summary(q({ scope, base: scope === 'branch' ? 'theirs' : '' }));
    const rows = summary.files.filter((file) => file.path === 'c.txt');
    assert.equal(rows.length, 1, scope + ': one row'); assert.equal(rows[0].status, 'U', scope); assert.equal(rows[0].flags.conflict, true, scope);
    const file = await svc.file(q({ scope, base: scope === 'branch' ? 'theirs' : '', path: 'c.txt' }));
    assert.equal(file.kind, 'text', scope); assert.equal(file.old, 'a\nY\nc\n', scope);
    assert.match(file.new, /<<<<<<< /, scope); assert.match(file.new, />>>>>>> theirs/, scope);
  }
  const staged = await svc.summary(q({ scope: 'staged' }));
  assert.deepEqual(staged.files.filter((file) => file.path === 'c.txt').map((file) => file.status), ['U']);
  const card = await svc.file(q({ scope: 'staged', path: 'c.txt' }));
  assert.equal(card.kind, 'card'); assert.equal(card.reason, 'conflict'); assert.match(card.note, /unresolved merge conflict/);
  // resolved: the file is an ordinary change again
  writeFileSync(join(root, 'c.txt'), 'a\nZ\nc\n'); sh(root, 'add', 'c.txt');
  const after = await service(root).summary(q({}));
  assert.deepEqual(after.files.filter((file) => file.path === 'c.txt').map((file) => [file.status, file.flags.conflict]), [['M', false]]);
});

test('untracked files are capped at 2000 with a count of the rest, and a flood of them still opens the repository', async (t) => {
  const root = repo(t);
  mkdirSync(join(root, 'many'));
  for (let i = 0; i < 2300; i++) writeFileSync(join(root, 'many', `f${String(i).padStart(4, '0')}.txt`), 'x\n');
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  const summary = await service(root).summary(q({}));
  assert.equal(summary.files.filter((file) => file.status === '?').length, 2000);
  assert.equal(summary.untracked.more, 300); assert.equal(summary.untracked.directories, 0);
  assert.equal(summary.files.find((file) => file.path === 'a.txt').status, 'M');       // tracked changes are never crowded out
  assert.ok(summary.files.every((file) => file.path !== 'many/f2299.txt'));
});

test('so many untracked files that git status overflows still returns the tracked changes and says what is not shown', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  const long = 'd'.repeat(120);
  for (let d = 0; d < 6; d++) {
    const dir = join(root, `${long}${d}`); mkdirSync(dir);
    for (let i = 0; i < 6000; i++) writeFileSync(join(dir, `${'f'.repeat(30)}${i}.txt`), '');
  }
  const summary = await service(root).summary(q({}));
  assert.deepEqual(summary.files.map((file) => [file.path, file.status]), [['a.txt', 'M']]);
  assert.equal(summary.untracked.directories, 6);                                       // one note per directory, not one failure
});

test('a hand-edited worktree entry that points at another repository is not offered', async (t) => {
  const root = repo(t);
  const other = repo(t); writeFileSync(join(other, 'secret.txt'), 'other repo\n');
  const tree = join(mkdtempSync(join(tmpdir(), 'clideck-changes-wt-')), 'w'); t.after(() => rmSync(join(tree, '..'), { recursive: true, force: true }));
  sh(root, 'worktree', 'add', '-q', '-b', 'feature', tree, 'HEAD');
  const svc = service(root);
  assert.equal((await svc.info(q({}))).worktrees.length, 2);
  const entry = join(root, '.git', 'worktrees');
  const name = require('node:fs').readdirSync(entry)[0];
  writeFileSync(join(entry, name, 'gitdir'), join(other, '.git') + '\n');                // what a hand edit would do
  const forged = service(root);
  const info = await forged.info(q({}));
  assert.deepEqual(info.worktrees.map((w) => w.path), [require('node:fs').realpathSync(root)]);
  await rejects(forged.summary(q({ wt: 'not-a-listed-id' })), 'bad_worktree');
});

test('two large staged sides give a card, not an error', async (t) => {
  const root = repo(t);
  const big = (tag) => Array.from({ length: 90000 }, (_, i) => `${tag} line ${i} ........................`).join('\n') + '\n';
  writeFileSync(join(root, 'big.txt'), big('old')); sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'big');
  writeFileSync(join(root, 'big.txt'), big('new')); sh(root, 'add', 'big.txt');
  const svc = service(root);
  const file = await svc.file(q({ scope: 'staged', path: 'big.txt' }));
  assert.ok(Buffer.byteLength(big('old')) > 3 * 1024 * 1024 && Buffer.byteLength(big('old')) < LIMITS.chars);
  assert.equal(file.kind, 'card'); assert.equal(file.reason, 'large');
});

test('concurrent file requests share one listing, and the busy answer says to retry', async (t) => {
  const root = repo(t);
  for (let i = 0; i < 5; i++) writeFileSync(join(root, `n${i}.txt`), `n${i}\n`);
  const svc = service(root);
  let runs = 0; const original = svc.listNow.bind(svc);
  svc.listNow = (...args) => { runs++; return original(...args); };
  const results = await Promise.all(['n0', 'n1', 'n2', 'n3', 'n4', 'a'].map((name) => svc.file(q({ path: name + '.txt' })).catch((error) => error)));
  const ok = results.filter((r) => r && r.ok);
  assert.ok(ok.length >= 5, 'most requests were served');
  assert.ok(runs <= 2, 'listed once for the burst (got ' + runs + ')');
  assert.equal(svc.listings.size, 0);
  const sent = [];
  const busy = { allowLocalApi: () => true, allowLocalHost: () => true, persistence: { get: () => ({ id: 'S', cwd: root }) } };
  const jam = service(root); jam.running = 6;
  const original2 = changes.__service;
  void original2;
  await jam.file(q({ path: 'n0.txt' })).then(() => assert.fail('expected busy'), (error) => { assert.equal(error.code, 'busy'); assert.equal(error.status, 503); });
  void sent; void busy;
});

test('an empty file is a card, whether it is new, untracked or deleted', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'e.txt'), ''); sh(root, 'add', 'e.txt'); sh(root, 'commit', '-qm', 'empty');
  writeFileSync(join(root, 'new-empty.txt'), '');
  const svc = service(root);
  const fresh = await svc.file(q({ path: 'new-empty.txt' }));
  assert.equal(fresh.kind, 'card'); assert.equal(fresh.reason, 'empty');
  rmSync(join(root, 'e.txt'));
  const gone = await svc.file(q({ path: 'e.txt' }));
  assert.equal(gone.kind, 'card'); assert.equal(gone.reason, 'empty'); assert.match(gone.note, /deleted/);
  writeFileSync(join(root, 'a.txt'), '');                              // emptied, not new: still a diff of the lines that went
  assert.equal((await svc.file(q({ path: 'a.txt' }))).kind, 'text');
});

test('polling: numstat runs again only when a changed file or the file list moved', async (t) => {
  const root = repo(t);
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  const svc = service(root);
  let runs = 0;
  const original = svc.numstatFor.bind(svc);
  svc.numstatFor = (ctx, spec, raw, status) => original({ ...ctx, run: (args, ...rest) => { if (args.includes('--numstat')) runs++; return ctx.run(args, ...rest); } }, spec, raw, status);
  const first = byPath(await svc.summary(q({ scope: 'uncommitted' })));
  assert.equal(first['a.txt'].additions, 1); assert.equal(runs, 1);
  await svc.summary(q({ scope: 'uncommitted' })); await svc.summary(q({ scope: 'uncommitted' }));
  assert.equal(runs, 1, 'unchanged polls reuse the counts');
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\nsix\n');
  const second = byPath(await svc.summary(q({ scope: 'uncommitted' })));
  assert.equal(runs, 2); assert.equal(second['a.txt'].additions, 3, 'an edit refreshes the counts');
  writeFileSync(join(root, 'b.txt'), 'x\n'); sh(root, 'add', 'b.txt');
  await svc.summary(q({ scope: 'uncommitted' }));
  assert.equal(runs, 3, 'a new file in the list refreshes them too');
});

test('a file opened after its parent directory was swapped for a link is not read', async (t) => {
  const root = repo(t), outside = mkdtempSync(join(tmpdir(), 'clideck-changes-out-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'secret\n'); writeFileSync(join(root, 'in.txt'), 'in\n');
  const { promises: fsp } = require('node:fs');
  const inside = await fsp.open(join(root, 'in.txt'), 'r'), stray = await fsp.open(join(outside, 'secret.txt'), 'r');
  try {
    assert.equal(await changes.handleInside(inside, root, 'in.txt'), true);
    assert.equal(await changes.handleInside(stray, root, 'in.txt'), false, 'a descriptor that resolves outside the worktree is refused');
  } finally { await inside.close(); await stray.close(); }
});

test('polling: an edit that keeps its size and restores its mtime still recounts', async (t) => {
  const { utimesSync, statSync } = require('node:fs');
  const root = repo(t);
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\nfour\n');             // 4 lines, 1 added over the committed 3
  const svc = service(root);
  const file = join(root, 'a.txt'), before = statSync(file);
  assert.equal(byPath(await svc.summary(q({ scope: 'uncommitted' })))['a.txt'].additions, 1);
  writeFileSync(file, 'one\ntwo\nTHREE\nfour\n');                             // same size, different line
  utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);                            // mtime restored (touch -r, cp -p)
  const after = byPath(await svc.summary(q({ scope: 'uncommitted' })));
  assert.deepEqual([after['a.txt'].additions, after['a.txt'].deletions], [2, 1], 'the counts follow the new content');
});

test('readWorktree: a file that is not where its path says is not read', async (t) => {
  const root = repo(t), outside = mkdtempSync(join(tmpdir(), 'clideck-changes-race-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub', 'f.txt'), 'inside\n'); writeFileSync(join(outside, 'secret.txt'), 'secret\n');
  const { promises: fsp } = require('node:fs');
  assert.equal((await readWorktree(root, 'sub/f.txt', 1024)).data.toString(), 'inside\n');
  // The parent directory is swapped for a link after the parent check: simulate it at the open.
  const realOpen = fsp.open;
  fsp.open = (path, ...rest) => realOpen.call(fsp, String(path).endsWith('f.txt') ? join(outside, 'secret.txt') : path, ...rest);
  try { assert.deepEqual(await readWorktree(root, 'sub/f.txt', 1024), { missing: true }); }
  finally { fsp.open = realOpen; }
});

test('file requests reuse the listing the summary just made; a summary always reads fresh', async (t) => {
  const root = repo(t);
  for (let i = 0; i < 4; i++) writeFileSync(join(root, `f${i}.txt`), `${i}\n`);
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  const svc = service(root);
  let listings = 0;
  const original = svc.listNow.bind(svc);
  svc.listNow = (...args) => { listings++; return original(...args); };
  await svc.summary(q({ scope: 'uncommitted' }));
  assert.equal(listings, 1);
  for (const path of ['a.txt', 'f0.txt', 'f1.txt', 'f2.txt', 'f3.txt']) assert.equal((await svc.file(q({ scope: 'uncommitted', path }))).ok, true);
  assert.equal(listings, 1, 'five file requests after one summary list nothing again');
  await svc.summary(q({ scope: 'uncommitted' }));
  assert.equal(listings, 2, 'the next summary lists afresh');
  await rejects(svc.file(q({ scope: 'uncommitted', path: 'not-changed.txt' })), 'not_changed');
  assert.equal(listings, 3, 'a path that is not in a reused listing is checked against a fresh one before it is refused');
  writeFileSync(join(root, 'f0.txt'), 'changed since\nmore\n');
  const moved = await svc.file(q({ scope: 'uncommitted', path: 'f0.txt' }));
  assert.equal(moved.ok, true);
  assert.equal(listings, 4, 'a file whose stat moved since the listing forces a fresh one');
  assert.equal(moved.additions, 2, 'and the answer follows the file');
});
