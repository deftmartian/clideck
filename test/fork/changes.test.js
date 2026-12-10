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

// ── repository chooser: /api/changes/repos and the `repo` parameter ───────────────────────────────────────
function plainFolder(t) {
  const root = mkdtempSync(join(tmpdir(), 'clideck-repos-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function repoIn(parent, name, { file = 'a.txt', text = 'one\n' } = {}) {
  const dir = join(parent, name); mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main'); sh(dir, 'config', 'user.name', 'T'); sh(dir, 'config', 'user.email', 't@e.invalid');
  writeFileSync(join(dir, file), text); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'init');
  return dir;
}
function services(cwds, options = {}) {
  const entries = new Map(Object.entries(cwds).map(([id, cwd]) => [id, { id, cwd }]));
  return new Changes({ persistence: { get: (id) => entries.get(id) } }, options);
}
const realOf = (path) => require('node:fs').realpathSync(path);
const names = (list) => list.repos.map((r) => r.name);

test('repos: a folder that is not a repository lists the repositories below it, with kinds, ids and branches', async (t) => {
  const root = plainFolder(t);
  const one = repoIn(root, 'one'), two = repoIn(root, 'two');
  const nested = repoIn(join(root, 'group', 'deep'), 'three');
  sh(one, 'branch', 'feature');
  sh(one, 'worktree', 'add', '-q', '-b', 'wt-branch', join(root, 'one-wt'));
  const mod = repoIn(root, 'sub-src');
  sh(two, 'submodule', 'add', mod, 'vendor');                           // a submodule checked out inside `two`
  sh(root, 'init', '-q', '--bare', 'bare.git');                        // a bare repository: neither listed nor descended
  sh(join(root, 'bare.git'), 'worktree', 'add', '-q', '--orphan', '-b', 'o', join(root, 'bare-wt'));
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true }); repoIn(join(root, 'node_modules'), 'hidden');
  const svc = services({ S: root });
  const list = await svc.repos(q({}));
  assert.equal(list.ok, true); assert.equal(list.root, realOf(root)); assert.equal(list.home, null); assert.equal(list.live, null);
  assert.equal(list.partial, false); assert.ok(list.scanned > 3);
  const byName = Object.fromEntries(list.repos.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName).sort(), ['bare-wt', 'one', 'one-wt', 'sub-src', 'three', 'two', 'vendor']);
  assert.equal(byName.one.kind, 'repo'); assert.equal(byName.one.branch, 'main'); assert.equal(byName.one.where, 'below'); assert.equal(byName.one.rel, 'one');
  assert.equal(byName['one-wt'].kind, 'worktree'); assert.equal(byName['one-wt'].branch, 'wt-branch');
  assert.equal(byName['bare-wt'].kind, 'worktree');
  assert.equal(byName.vendor.kind, 'submodule'); assert.equal(byName.three.rel, 'group/deep/three');
  assert.ok(list.repos.every((r) => /^[0-9a-f]{16}$/.test(r.id) && r.active > 0));
  assert.equal(new Set(list.repos.map((r) => r.id)).size, list.repos.length);
  assert.ok(nested);
  assert.ok(list.repos.every((r, i) => i === 0 || list.repos[i - 1].active >= r.active), 'newest activity first');
});

test('repos: the session folder\'s repository comes first, then the live folder\'s, then siblings and ancestors', async (t) => {
  const root = plainFolder(t);
  const outer = repoIn(root, 'outer'), sibling = repoIn(root, 'sibling'), live = repoIn(root, 'elsewhere');
  const inner = repoIn(join(outer, 'packages'), 'inner');
  const fsMod = require('node:fs');
  const svc = services({ S: join(outer, 'packages') });
  svc.server.sessions = new Map([['S', { terminal: { pid: process.pid } }]]);
  const originalCwd = process.cwd();
  process.chdir(live);                                                  // this process's own live folder stands in for the agent's
  let list;
  try { list = await svc.repos(q({})); } finally { process.chdir(originalCwd); }
  void fsMod;
  assert.equal(list.repos[0].path, realOf(outer)); assert.equal(list.repos[0].where, 'session');
  assert.equal(list.home, list.repos[0].id);
  assert.equal(list.repos[1].path, realOf(live)); assert.equal(list.repos[1].where, 'live'); assert.equal(list.live, list.repos[1].id);
  const where = Object.fromEntries(list.repos.map((r) => [r.name, r.where]));
  assert.equal(where.inner, 'below'); assert.equal(where.outer, 'session');
  assert.ok(sibling && inner);
  // From a folder that is itself a repository, its siblings are offered too ("nearby").
  const own = services({ S: outer });
  const nearby = await own.repos(q({}));
  assert.equal(nearby.repos.find((r) => r.name === 'sibling').where, 'nearby');
  assert.equal(nearby.repos[0].name, 'outer');
  // A repository above the scan root is "above".
  const deep = services({ S: join(root, 'plain-sub') });
  mkdirSync(join(root, 'plain-sub'));
  sh(root, 'init', '-q', '-b', 'main');
  const above = await deep.repos(q({}));
  assert.equal(above.repos.find((r) => r.path === realOf(root)).where, 'session', 'the repository containing the session folder is the session one');
});

test('repo: info, summary and file follow the chosen repository; unknown, forged and foreign ids are refused', async (t) => {
  const root = plainFolder(t);
  const a = repoIn(root, 'alpha'), b = repoIn(root, 'beta');
  writeFileSync(join(a, 'a.txt'), 'one\nA\n'); writeFileSync(join(b, 'only-b.txt'), 'b\n');
  sh(a, 'worktree', 'add', '-q', '-b', 'side', join(root, 'alpha-wt'));
  const svc = services({ S: root, T: root });
  await rejects(svc.summary(q({})), 'not_a_repo');                        // the session folder itself is no repository
  const list = await svc.repos(q({}));
  const idA = list.repos.find((r) => r.name === 'alpha').id, idB = list.repos.find((r) => r.name === 'beta').id;
  const infoA = await svc.info(q({ repo: idA }));
  assert.equal(infoA.repo.id, idA); assert.equal(infoA.repo.name, 'alpha'); assert.equal(infoA.root, realOf(a));
  assert.deepEqual((await svc.summary(q({ repo: idA }))).files.map((f) => f.path), ['a.txt']);
  assert.deepEqual((await svc.summary(q({ repo: idB }))).files.map((f) => f.path), ['only-b.txt']);
  assert.equal((await svc.file(q({ repo: idA, path: 'a.txt' }))).kind, 'text');
  await rejects(svc.file(q({ repo: idB, path: 'a.txt' })), 'not_changed');
  for (const bad of ['0123456789abcdef', 'zz', '../x', idA.toUpperCase(), 'a'.repeat(300)]) await rejects(svc.info(q({ repo: bad })), 'bad_repo');
  await rejects(svc.summary(q({ repo: '0123456789abcdef' })), 'bad_repo');
  await rejects(svc.file(q({ repo: '0123456789abcdef', path: 'a.txt' })), 'bad_repo');
  await rejects(services({ S: root }).info(q({ repo: idA })), 'bad_repo');            // never listed for this service / session
  await rejects(svc.info(new URLSearchParams({ sessionId: 'T', repo: idA })), 'bad_repo');   // listed for S only
  // A worktree id from repository A is not valid under B.
  const infoA2 = await svc.info(q({ repo: idA }));
  const wtOfA = infoA2.worktrees.find((w) => w.name === 'alpha-wt').id;
  await rejects(svc.summary(q({ repo: idB, wt: wtOfA })), 'bad_worktree');
  assert.equal((await svc.summary(q({ repo: idA, wt: wtOfA }))).ok, true);
});

test('repo: a repository deleted after it was listed is a not_a_repo answer, a replaced .git link too', async (t) => {
  const root = plainFolder(t);
  const a = repoIn(root, 'alpha'), b = repoIn(root, 'beta');
  const svc = services({ S: root });
  const list = await svc.repos(q({}));
  const idA = list.repos.find((r) => r.name === 'alpha').id, idB = list.repos.find((r) => r.name === 'beta').id;
  rmSync(join(a, '.git'), { recursive: true });
  await rejects(svc.info(q({ repo: idA })), 'not_a_repo');
  const elsewhere = plainFolder(t); sh(elsewhere, 'init', '-q');
  rmSync(join(b, '.git'), { recursive: true }); symlinkSync(join(elsewhere, '.git'), join(b, '.git'));
  await rejects(svc.info(q({ repo: idB })), 'not_a_repo');
});

test('repo: a forged .git file lists as a repository but git refuses it', async (t) => {
  const root = plainFolder(t);
  mkdirSync(join(root, 'forged')); writeFileSync(join(root, 'forged', '.git'), 'gitdir: /nonexistent/place\n');
  const svc = services({ S: root });
  const list = await svc.repos(q({}));
  assert.deepEqual(names(list), ['forged']); assert.equal(list.repos[0].branch, '');
  await rejects(svc.info(q({ repo: list.repos[0].id })), 'not_a_repo');
});

test('repo: a repository with hostile config is still unsafe_config when chosen from the list', async (t) => {
  const root = plainFolder(t);
  const bad = repoIn(root, 'bad');
  sh(bad, 'config', 'filter.bad name.clean', 'cat'); writeFileSync(join(bad, 'a.txt'), 'x\n');
  const svc = services({ S: root });
  const list = await svc.repos(q({}));
  await rejects(svc.summary(q({ repo: list.repos[0].id })), 'unsafe_config');
});

test('repos: `from` is validated and only scans; the session folder is the default', async (t) => {
  const root = plainFolder(t), other = plainFolder(t);
  repoIn(root, 'here'); repoIn(other, 'there');
  const svc = services({ S: root });
  assert.deepEqual(names(await svc.repos(q({}))), ['here']);
  assert.deepEqual(names(await svc.repos(q({ from: other }))), ['there']);
  assert.equal((await svc.repos(q({ from: other }))).root, realOf(other));
  for (const bad of ['relative/path', '../x', 'a\0b', '/no/such/folder', join(root, 'here', 'a.txt'), '/' + 'x'.repeat(5000)]) await rejects(svc.repos(q({ from: bad })), 'bad_from');
  // a repository found through `from` is usable, and listing it did not run git (a hostile .git/config is not read here)
  const id = (await svc.repos(q({ from: other }))).repos[0].id;
  assert.equal((await svc.summary(q({ repo: id }))).ok, true);
});

test('repos: depth, directory and time caps give partial answers; the repo cap lists the first 200', async (t) => {
  const root = plainFolder(t);
  repoIn(join(root, 'a', 'b', 'c'), 'deep'); repoIn(root, 'top');
  const shallow = await services({ S: root }, { discovery: { maxDepth: 2 } }).repos(q({}));
  assert.deepEqual(names(shallow), ['top']); assert.equal(shallow.partial, true);
  const quiet = plainFolder(t);
  mkdirSync(join(repoIn(quiet, 'proj'), 'src', 'a', 'b', 'c'), { recursive: true });
  const inside = await services({ S: quiet }, { discovery: { maxDepth: 2 } }).repos(q({}));
  assert.deepEqual(names(inside), ['proj']); assert.equal(inside.partial, false, 'a repository\'s own deep source tree is not a truncation');
  const few = await services({ S: root }, { discovery: { maxDirs: 2 } }).repos(q({}));
  assert.equal(few.partial, true);
  let clock = 0;
  const timed = await require('../../src/fork/repo-discovery').discover({ root, limits: { budgetMs: 5 }, now: () => (clock += 10) });
  assert.equal(timed.partial, true);
  const capped = await services({ S: root }, { discovery: { maxRepos: 1 } }).repos(q({}));
  assert.equal(capped.repos.length, 1); assert.equal(capped.partial, true);
  assert.equal((await services({ S: root }).repos(q({}))).partial, false);
});

test('repos: symlink loops, unreadable folders and many siblings do not break the scan', async (t) => {
  const root = plainFolder(t);
  repoIn(root, 'good');
  symlinkSync(root, join(root, 'loop'));                                // a link to the scan root itself
  mkdirSync(join(root, 'locked')); chmodSync(join(root, 'locked'), 0);
  let list;
  try { list = await services({ S: root }).repos(q({})); } finally { chmodSync(join(root, 'locked'), 0o755); }
  assert.deepEqual(names(list), ['good']);
  // siblings beyond the cap are counted as partial
  const parent = plainFolder(t);
  const home = repoIn(parent, 'home');
  for (let i = 0; i < 6; i++) mkdirSync(join(parent, `d${i}`));
  const capped = await services({ S: home }, { discovery: { maxSiblings: 3 } }).repos(q({}));
  assert.equal(capped.partial, true);
});

test('repos: cached for 30 s per session and folder, `fresh=1` bypasses, and ids survive a cache hit', async (t) => {
  const root = plainFolder(t);
  repoIn(root, 'first');
  const svc = services({ S: root });
  const one = await svc.repos(q({}));
  repoIn(root, 'second');
  assert.deepEqual(names(await svc.repos(q({}))), ['first'], 'a repeat within 30 s is served from the cache');
  assert.deepEqual(names(await svc.repos(q({ fresh: '1' }))).sort(), ['first', 'second']);
  svc.repoIds.clear();
  await svc.repos(q({}));
  assert.equal((await svc.info(q({ repo: one.repos[0].id }))).ok, true, 'a cache hit re-registers the ids');
  await rejects(svc.repos(q({ sessionId: 'nobody' })), 'unknown_session');
});

test('repo ids: capped per session and in the number of sessions', async (t) => {
  const svc = services({ S: '/' });
  const entry = { id: 'S' };
  svc.rememberRepos(entry, Array.from({ length: 450 }, (_, i) => ({ id: String(i).padStart(16, '0'), path: '/p' + i })));
  assert.equal(svc.repoIds.get('S').size, 400);
  assert.equal(svc.repoIds.get('S').has('0000000000000449'), true); assert.equal(svc.repoIds.get('S').has('0000000000000000'), false);
  for (let i = 0; i < 70; i++) svc.rememberRepos({ id: 'sess' + i }, [{ id: 'f'.repeat(16), path: '/p' }]);
  assert.equal(svc.repoIds.size, 64);
  void t;
});

test('repos: a mount point next to the session repository is not touched, and a hung call answers slow_disk on time', async (t) => {
  const root = plainFolder(t);
  for (const name of ['own', 'mounted']) { mkdirSync(join(root, name)); sh(join(root, name), 'init', '-q', '-b', 'main'); }
  const { discover } = require('../../src/fork/repo-discovery');
  const mountPoints = new Set([realOf(join(root, 'mounted'))]);
  const found = await discover({ root: realOf(join(root, 'own')), home: realOf(join(root, 'own')), siblings: true, mountPoints });
  assert.deepEqual(found.repos.map((r) => r.path), [realOf(join(root, 'own'))], 'the sibling on another mount is skipped');

  // A filesystem call outside the walk that never comes back (a dead mount): the route gives up at the ceiling.
  const fsp = require('node:fs').promises;
  const real = fsp.realpath;
  const hang = realOf(join(root, 'own'));
  fsp.realpath = (path, ...rest) => (path === hang ? new Promise(() => {}) : real.call(fsp, path, ...rest));
  try {
    const svc = services({ S: hang }, { discovery: { budgetMs: 50, graceMs: 50 } });
    const started = Date.now();
    await rejects(svc.repos(q({})), 'slow_disk');
    assert.ok(Date.now() - started < 1500, 'answered at the ceiling');
  } finally { fsp.realpath = real; }
});

// ── discovery without git: a `.git` directory is all classify() needs, so these use bare folders ──
const discovery = require('../../src/fork/repo-discovery');
function fakeRepo(parent, name) { mkdirSync(join(parent, name, '.git'), { recursive: true }); return realOf(join(parent, name)); }
const relsOf = (result, base) => result.repos.map((r) => require('node:path').relative(base, r.path) || '.');

test('discovery: a bare repository (HEAD file, objects and refs folders) is pruned; anything less is an ordinary folder', async (t) => {
  const root = realOf(plainFolder(t));
  const make = (name, { head = true, objects = 'dir', refs = 'dir' } = {}) => {
    mkdirSync(join(root, name));
    if (head) writeFileSync(join(root, name, 'HEAD'), 'ref: refs/heads/main\n');
    for (const [entry, kind] of [['objects', objects], ['refs', refs]]) {
      if (kind === 'dir') mkdirSync(join(root, name, entry)); else if (kind === 'file') writeFileSync(join(root, name, entry), '');
    }
    fakeRepo(join(root, name), 'inner');
  };
  make('bare');
  make('no-head', { head: false });
  make('no-refs', { refs: null });
  make('objects-file', { objects: 'file' });
  make('refs-file', { refs: 'file' });
  const result = await discovery.discover({ root, mountPoints: new Set() });
  assert.deepEqual(relsOf(result, root).sort(), ['no-head/inner', 'no-refs/inner', 'objects-file/inner', 'refs-file/inner']);
});

test('discovery: a folder or root link skipped as another mount makes the answer partial', async (t) => {
  const root = realOf(plainFolder(t));
  fakeRepo(root, 'here');
  const clean = await discovery.discover({ root, mountPoints: new Set(['/']) });
  assert.deepEqual([relsOf(clean, root), clean.partial], [['here'], false], '(set-up) nothing skipped, not partial');

  mkdirSync(join(root, 'nfs')); fakeRepo(join(root, 'nfs'), 'hidden');
  const child = await discovery.discover({ root, mountPoints: new Set(['/', join(root, 'nfs')]) });
  assert.deepEqual([relsOf(child, root), child.partial], [['here'], true], 'a mount point below the root');

  const remote = realOf(plainFolder(t));
  fakeRepo(remote, 'far');
  rmSync(join(root, 'nfs'), { recursive: true });
  symlinkSync(remote, join(root, 'remote-link'));
  const linked = await discovery.discover({ root, mountPoints: new Set(['/', remote]) });
  assert.deepEqual([relsOf(linked, root), linked.partial], [['here'], true], 'a root link into another mount');

  const sibling = realOf(plainFolder(t));
  const own = fakeRepo(sibling, 'own'); fakeRepo(sibling, 'mounted');
  const nearby = await discovery.discover({ root: own, home: own, siblings: true, mountPoints: new Set(['/', join(sibling, 'mounted')]) });
  assert.deepEqual([relsOf(nearby, sibling), nearby.partial], [['own'], true], 'a sibling on another mount');
});

test('anchor: a listed repository whose .git is neither a file nor a folder (a FIFO, a socket) is not_a_repo', async (t) => {
  const root = plainFolder(t);
  repoIn(root, 'alpha');
  const svc = services({ S: root });
  const id = (await svc.repos(q({}))).repos.find((r) => r.name === 'alpha').id;
  assert.equal((await svc.anchor({ id: 'S', cwd: root }, id)), realOf(join(root, 'alpha')), '(set-up) a real .git folder anchors');
  const fsp = require('node:fs').promises;
  const lstat = fsp.lstat;
  fsp.lstat = async (path, ...rest) => (String(path).endsWith('/alpha/.git')
    ? { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false, isFIFO: () => true }
    : lstat.call(fsp, path, ...rest));
  t.after(() => { fsp.lstat = lstat; });
  await rejects(svc.anchor({ id: 'S', cwd: root }, id), 'not_a_repo');
  await rejects(svc.info(q({ repo: id })), 'not_a_repo');
});

test('discovery: a .git file\'s gitdir with a NUL byte is refused; worktrees and submodules are told apart by the target', async (t) => {
  const root = plainFolder(t);
  const gitFile = (name, text) => { mkdirSync(join(root, name)); writeFileSync(join(root, name, '.git'), text); return join(root, name); };
  assert.equal(await discovery.classify(gitFile('nul', 'gitdir: /srv/x\0y\n')), null);
  assert.equal(await discovery.classify(gitFile('none', 'not a pointer\n')), null);
  assert.deepEqual(await discovery.classify(gitFile('wt', 'gitdir: /srv/r/.git/worktrees/w\r\n')), { kind: 'worktree', gitDir: '/srv/r/.git/worktrees/w' });
  assert.deepEqual(await discovery.classify(gitFile('sub', 'gitdir: ../r/.git/modules/m \n')), { kind: 'submodule', gitDir: join(root, 'r/.git/modules/m') });
  assert.equal((await discovery.classify(gitFile('plain', 'gitdir:/srv/r.git'))).kind, 'repo');
});

test('discovery: equal activity sorts by path; the session and live repositories come first', async (t) => {
  const base = realOf(plainFolder(t));
  fakeRepo(base, '');                                          // `base` itself is a repository: found "above" the scan
  mkdirSync(join(base, 'scan'));
  for (const name of ['b', 'c', 'a']) fakeRepo(join(base, 'scan'), name);
  const scan = join(base, 'scan');
  const plain = await discovery.discover({ root: scan, mountPoints: new Set() });
  assert.deepEqual(relsOf(plain, base), ['.', 'scan/a', 'scan/b', 'scan/c'], 'no activity anywhere: path order, the later "above" included');
  const homed = await discovery.discover({ root: scan, home: join(scan, 'c'), live: join(scan, 'b'), mountPoints: new Set() });
  assert.deepEqual(relsOf(homed, base), ['scan/c', 'scan/b', '.', 'scan/a']);
});

test('discovery: a repository named by several sources keeps the strongest: session, live, below, nearby, above', async (t) => {
  const parent = realOf(plainFolder(t));
  const own = fakeRepo(parent, 'own'), sib = fakeRepo(parent, 'sib'), liv = fakeRepo(parent, 'liv');
  const result = await discovery.discover({ root: parent, home: own, live: liv, siblings: true, mountPoints: new Set() });
  const where = Object.fromEntries(result.repos.map((r) => [r.path, r.where]));
  assert.deepEqual(where, { [own]: 'session', [liv]: 'live', [sib]: 'below' });
  assert.deepEqual([result.home, result.live], [own, liv]);
  const nearby = await discovery.discover({ root: own, home: own, siblings: true, mountPoints: new Set() });
  assert.deepEqual(Object.fromEntries(nearby.repos.map((r) => [r.path, r.where])), { [own]: 'session', [sib]: 'nearby', [liv]: 'nearby' });
});

test('discovery: maxSiblings and maxRepos are exact; siblings that are links, files or skipped names are not looked at', async (t) => {
  const parent = realOf(plainFolder(t));
  const own = fakeRepo(parent, 'own');
  mkdirSync(join(parent, 'd1')); mkdirSync(join(parent, 'd2'));
  const sibs = (max) => discovery.discover({ root: own, home: own, siblings: true, limits: { maxSiblings: max }, mountPoints: new Set() });
  assert.equal((await sibs(3)).partial, false, 'three entries, cap three');
  assert.equal((await sibs(2)).partial, true);
  // links, files and skipped names next to the session repository
  const elsewhere = realOf(plainFolder(t));
  symlinkSync(fakeRepo(elsewhere, 'target'), join(parent, 'linked'));
  fakeRepo(parent, 'node_modules');
  writeFileSync(join(parent, 'notes.txt'), '');
  assert.deepEqual(relsOf(await sibs(10), parent), ['own']);
  // the repository cap
  const scan = realOf(plainFolder(t));
  fakeRepo(scan, 'r1'); fakeRepo(scan, 'r2');
  const capped = (max) => discovery.discover({ root: scan, limits: { maxRepos: max }, mountPoints: new Set() });
  const two = await capped(2);
  assert.deepEqual([two.repos.length, two.partial], [2, false]);
  const one = await capped(1);
  assert.deepEqual([one.repos.length, one.partial], [1, true]);
});

test('discovery: an abort stops the sibling and ancestor passes, not only the walk', async (t) => {
  const base = realOf(plainFolder(t));
  fakeRepo(base, '');                                          // an ancestor repository
  mkdirSync(join(base, 'p'));
  const parent = join(base, 'p');
  const own = fakeRepo(parent, 'own'); fakeRepo(parent, 'sib');
  const fsp = require('node:fs').promises;
  const { readdir, lstat } = fsp;
  t.after(() => { fsp.readdir = readdir; fsp.lstat = lstat; });
  const all = await discovery.discover({ root: own, home: own, siblings: true, mountPoints: new Set() });
  assert.deepEqual(relsOf(all, base).sort(), ['.', 'p/own', 'p/sib'], 'without an abort: the sibling and the ancestor');

  const during = new AbortController();
  fsp.readdir = (path, ...rest) => { if (path === parent) during.abort(); return readdir.call(fsp, path, ...rest); };
  const siblings = await discovery.discover({ root: own, home: own, siblings: true, mountPoints: new Set(), signal: during.signal });
  assert.deepEqual(relsOf(siblings, base), ['p/own'], 'aborted as the siblings are listed: no sibling, no ancestor');
  assert.equal(siblings.partial, true);
  fsp.readdir = readdir;

  const climbing = new AbortController(), looked = [];
  fsp.lstat = (path, ...rest) => { looked.push(path); if (path === join(parent, '.git')) climbing.abort(); return lstat.call(fsp, path, ...rest); };
  const ancestors = await discovery.discover({ root: own, mountPoints: new Set(), signal: climbing.signal });
  assert.deepEqual(relsOf(ancestors, base), ['p/own'], 'aborted on the first ancestor: the climb stops there');
  assert.ok(!looked.includes(join(base, '.git')), 'nothing above the abort is touched');
  assert.equal(ancestors.partial, true);
});

test('repos: reaching the ceiling aborts the discovery it gave up on', async (t) => {
  const parent = realOf(plainFolder(t));
  const own = fakeRepo(parent, 'own');
  for (const name of ['s1', 's2', 's3', 's4']) mkdirSync(join(parent, name));
  const fsp = require('node:fs').promises;
  const lstat = fsp.lstat, looked = [];
  fsp.lstat = (path, ...rest) => {
    if (/\/s\d\/\.git$/.test(String(path))) {
      looked.push(path);
      if (looked.length === 1) return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), 250));
    }
    return lstat.call(fsp, path, ...rest);
  };
  t.after(() => { fsp.lstat = lstat; });
  const svc = services({ S: own }, { discovery: { budgetMs: 50, graceMs: 50 } });
  await rejects(svc.repos(q({})), 'slow_disk');
  await new Promise((resolve) => setTimeout(resolve, 400));    // the slow sibling answers; nothing after it is asked
  assert.equal(looked.length, 1, `siblings looked at after the ceiling: ${looked.slice(1).join(', ')}`);
});
