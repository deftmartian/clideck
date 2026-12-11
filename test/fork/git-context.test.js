'use strict';
// Fork: git branch / worktree context (src/fork/git-context.js, POST /api/files/git). Repositories are mostly built
// by hand (a `.git` folder and a HEAD file), which is all the probe reads; one linked worktree is made by git itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const ctx = require('../../src/fork/git-context');
const { HeadlessServer } = require('../../src/server');

const SHA = '0123456789abcdef0123456789abcdef01234567';
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function home(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-git-context-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
// A repository as the probe sees one: `.git/HEAD`.
function fakeRepo(dir, head = 'ref: refs/heads/main') {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), head + '\n');
  return dir;
}
// A `.git` file pointing at `gitDir` (made, with its HEAD, unless `make` is false).
function pointer(dir, gitDir, head = 'ref: refs/heads/side', make = true) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${gitDir}\n`);
  if (make) { mkdirSync(gitDir, { recursive: true }); writeFileSync(join(gitDir, 'HEAD'), head + '\n'); }
  return dir;
}
const ROOT_ONLY = new Set(['/']);   // as if everything lived on one filesystem

test('kinds and branches: repository, linked worktree, submodule, detached HEAD and a reftable stub', async (t) => {
  const h = home(t);
  const main = join(h, 'main'); mkdirSync(main);
  git(main, 'init', '-q', '-b', 'trunk'); git(main, 'config', 'user.name', 'T'); git(main, 'config', 'user.email', 't@e.invalid');
  writeFileSync(join(main, 'a.txt'), 'a\n'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'feature/x', join(h, 'wt'));
  fakeRepo(join(h, 'detached'), SHA);
  fakeRepo(join(h, 'reftable'), 'ref: refs/heads/.invalid');
  const sup = fakeRepo(join(h, 'super'));
  pointer(join(sup, 'lib'), join(sup, '.git', 'modules', 'lib'), 'ref: refs/heads/dev');
  // A bare repository's worktree: `<name>.git/worktrees/<id>`.
  pointer(join(h, 'barewt'), join(h, 'store.git', 'worktrees', 'barewt'), 'ref: refs/heads/b');
  mkdirSync(join(h, 'plain'));

  const kids = await ctx.children(h, { mountPoints: ROOT_ONLY });
  assert.deepEqual(Object.keys(kids).sort(), ['barewt', 'detached', 'main', 'reftable', 'super', 'wt'].map((n) => join(h, n)));
  assert.deepEqual(kids[join(h, 'main')], { root: join(h, 'main'), name: 'main', kind: 'repo', branch: 'trunk', detached: false, of: null });
  assert.deepEqual(kids[join(h, 'wt')], { root: join(h, 'wt'), name: 'wt', kind: 'worktree', branch: 'feature/x', detached: false, of: 'main' });
  assert.deepEqual(kids[join(h, 'detached')], { root: join(h, 'detached'), name: 'detached', kind: 'repo', branch: SHA.slice(0, 7), detached: true, of: null });
  assert.deepEqual(kids[join(h, 'reftable')], { root: join(h, 'reftable'), name: 'reftable', kind: 'repo', branch: '', detached: false, of: null });
  assert.equal(kids[join(h, 'barewt')].of, 'store', 'a bare main repository loses its .git suffix');

  const sub = await ctx.enclosing(join(sup, 'lib', 'src', 'deep'), { mountPoints: ROOT_ONLY });
  assert.deepEqual(sub, { root: join(sup, 'lib'), name: 'lib', kind: 'submodule', branch: 'dev', detached: false, of: null });
  const inWt = await ctx.enclosing(join(h, 'wt', 'missing', 'folder'), { mountPoints: ROOT_ONLY });
  assert.equal(inWt.root, join(h, 'wt'), 'a path that does not exist still climbs to its repository');
  assert.equal(await ctx.enclosing(join(h, 'plain'), { mountPoints: new Set([h]) }), null, 'nothing above, up to the mount root');

  assert.equal(ctx.worktreeOf('/x/proj/.git/worktrees/a'), 'proj');
  assert.equal(ctx.worktreeOf('/x/proj.git/worktrees/a'), 'proj');
  assert.equal(ctx.worktreeOf('/x/elsewhere/a'), null);
  assert.deepEqual(ctx.splitBranch('detached at abcdef0'), { branch: 'abcdef0', detached: true });
  assert.deepEqual(ctx.splitBranch('.invalid'), { branch: '', detached: false });
});

test('mounts: the climb stops at the path’s mount root; child mount points, links and SKIP names are not probed', async (t) => {
  const h = home(t);
  const outer = fakeRepo(join(h, 'outer'));
  const deep = join(outer, 'inner', 'deep'); mkdirSync(deep, { recursive: true });
  assert.equal((await ctx.enclosing(deep, { mountPoints: ROOT_ONLY })).root, outer, 'one filesystem: the climb reaches outer');
  assert.equal(await ctx.enclosing(deep, { mountPoints: new Set(['/', join(outer, 'inner')]) }), null, 'inner is a mount: outer is never reached');
  fakeRepo(join(outer, 'inner'));
  assert.equal((await ctx.enclosing(deep, { mountPoints: new Set(['/', join(outer, 'inner')]) })).root, join(outer, 'inner'), 'the mount root itself is checked');

  fakeRepo(join(h, 'mnt'));
  fakeRepo(join(h, 'node_modules'));
  fakeRepo(join(h, '.cache'));
  fakeRepo(join(h, 'real'));
  symlinkSync(join(h, 'real'), join(h, 'link'));
  const probed = [];
  const classify = (dir) => { probed.push(dir); return require('../../src/fork/repo-discovery').classify(dir); };
  const kids = await ctx.children(h, { mountPoints: new Set(['/', join(h, 'mnt')]), classify });
  assert.deepEqual(Object.keys(kids).sort(), [join(h, 'outer'), join(h, 'real')]);
  for (const name of ['mnt', 'node_modules', '.cache', 'link']) assert.ok(!probed.includes(join(h, name)), `${name} is never probed`);
});

test('a gitdir on another mount is reported by kind with no branch, and its HEAD is never opened', async (t) => {
  const h = home(t);
  const far = join(h, 'elsewhere');
  pointer(join(h, 'wt'), join(far, '.git', 'worktrees', 'wt'), 'ref: refs/heads/never');
  pointer(join(h, 'near'), join(h, 'store', '.git', 'worktrees', 'near'), 'ref: refs/heads/near');
  const opened = [];
  const readBranch = (gitDir) => { opened.push(gitDir); return require('../../src/fork/repo-discovery').readBranch(gitDir); };
  const mountPoints = new Set(['/', far]);
  const kids = await ctx.children(h, { mountPoints, readBranch });
  assert.deepEqual(kids[join(h, 'wt')], { root: join(h, 'wt'), name: 'wt', kind: 'worktree', branch: '', detached: false, of: 'elsewhere' });
  assert.equal(kids[join(h, 'near')].branch, 'near', 'the same mount reads normally');
  assert.ok(opened.includes(join(h, 'store', '.git', 'worktrees', 'near')));
  assert.deepEqual(opened.filter((p) => p.startsWith(far)), [], 'nothing on the other mount was opened');
  const before = opened.length;
  const climbed = await ctx.enclosing(join(h, 'wt', 'src'), { mountPoints, readBranch });
  assert.equal(climbed.branch, ''); assert.equal(opened.length, before);
});

test('children: sorted by name, the first 200 real folders probed one at a time', async (t) => {
  const h = home(t);
  for (let i = 0; i < 205; i++) mkdirSync(join(h, `d${String(i).padStart(3, '0')}`));
  fakeRepo(join(h, 'd001')); fakeRepo(join(h, 'd199')); fakeRepo(join(h, 'd204'));
  let active = 0, most = 0;
  const classify = async (dir) => { active++; most = Math.max(most, active); await new Promise((r) => setImmediate(r)); active--; return require('../../src/fork/repo-discovery').classify(dir); };
  const kids = await ctx.children(h, { mountPoints: ROOT_ONLY, classify, budgetMs: 10_000 });
  assert.deepEqual(Object.keys(kids), [join(h, 'd001'), join(h, 'd199')], 'd204 is past the first 200');
  assert.equal(most, 1, 'never two probes at once');

  // Whatever order readdir gives, the same folders are probed.
  const dirent = (name) => ({ name, isDirectory: () => true });
  const seen = [];
  const readdir = async () => ['zeta', 'alpha', 'mid', 'beta'].map(dirent);
  await ctx.children('/nowhere', { mountPoints: ROOT_ONLY, readdir, maxChildren: 2, classify: async (dir) => { seen.push(dir); return null; } });
  assert.deepEqual(seen, ['/nowhere/alpha', '/nowhere/beta']);
});

test('the ceiling: a slow or hung probe ends the run with what was found, marked partial', async (t) => {
  const h = home(t);
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) fakeRepo(join(h, name));
  const real = require('../../src/fork/repo-discovery').classify;
  const slow = async (dir) => { await new Promise((r) => setTimeout(r, 40)); return real(dir); };
  const started = Date.now();
  // h is its own mount here, so the climb above it is one probe and the budget goes to the children.
  const answer = await ctx.gitContext({ dirs: [h] }, { mountPoints: new Set(['/', h]), classify: slow, budgetMs: 250 });
  assert.equal(answer.partial, true);
  const found = Object.keys(answer.dirs[h].children);
  assert.ok(found.length >= 1 && found.length < 6, `some, not all (${found.length})`);
  assert.ok(Date.now() - started < 600, 'answered near the ceiling');

  let release;
  const hung = new Promise((r) => { release = r; });
  const t0 = Date.now();
  const stuck = await ctx.gitContext({ dirs: [h], files: [join(h, 'a', 'x.js')] }, { mountPoints: ROOT_ONLY, classify: () => hung, budgetMs: 80 });
  assert.equal(stuck.partial, true); assert.deepEqual(stuck.dirs, {}); assert.deepEqual(stuck.files, {});
  assert.ok(Date.now() - t0 < 400);
  let settled = false; stuck.pending.then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'the abandoned call is still out');
  release(null); await stuck.pending; assert.equal(settled, true);

  // Pre-aborted signal never invokes classify().
  let preAbortedCalls = 0;
  const ac = new AbortController(); ac.abort();
  const aborted = await ctx.gitContext({ dirs: [h] }, { mountPoints: ROOT_ONLY, signal: ac.signal, classify: () => { preAbortedCalls++; return null; } });
  assert.equal(aborted.partial, true);
  assert.equal(preAbortedCalls, 0, 'pre-aborted signal launches no fs call');

  const full = await ctx.gitContext({ dirs: [h], files: [join(h, 'b', 'src', 'x.js')] }, { mountPoints: ROOT_ONLY });
  assert.equal(full.partial, false);
  assert.equal(full.dirs[h].self, null);
  assert.equal(Object.keys(full.dirs[h].children).length, 6);
  assert.equal(full.files[join(h, 'b', 'src', 'x.js')].root, join(h, 'b'));
});

// ── HTTP ──
class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: id, provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '' });
  }
  close() { this.closed = true; }
  waitForClose() { return Promise.resolve(); }
}
async function withServer(t, fn) {
  const dataDir = home(t);
  const cwd = fakeRepo(join(dataDir, 'project'));
  const server = new HeadlessServer({ port: 0, dataDir: join(dataDir, 'data'), autoSaveMs: 0 });
  const session = new FakeSession('git-session', cwd);
  server.persistence.register(session); server.sessions.set(session.id, session);
  try {
    const { httpUrl } = await server.listen();
    const call = (body, { headers = {}, raw } = {}) => new Promise((resolve, reject) => {
      const data = raw ?? Buffer.from(JSON.stringify(body));
      const req = http.request(httpUrl + '/api/files/git', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} resolve({ status: res.statusCode, json }); });
      });
      req.on('error', reject); req.end(data);
    });
    await fn({ server, session, cwd, call, dataDir });
  } finally { await server.close(); }
}

test('POST /api/files/git: answers for folders and files, and refuses anything else', async (t) => {
  await withServer(t, async ({ session, cwd, call, dataDir }) => {
    mkdirSync(join(cwd, 'src'));
    const ok = await call({ sessionId: session.id, dirs: [dataDir, join(cwd, 'src')], files: [join(cwd, 'src', 'a.js')] });
    assert.equal(ok.status, 200); assert.equal(ok.json.ok, true); assert.equal(ok.json.partial, false);
    assert.equal(ok.json.dirs[dataDir].children[cwd].branch, 'main');
    assert.equal(ok.json.dirs[join(cwd, 'src')].self.root, cwd);
    assert.equal(ok.json.files[join(cwd, 'src', 'a.js')].name, 'project');
    assert.equal(ok.json.pending, undefined, 'the internal promise is not sent');

    const many = (n) => Array.from({ length: n }, (_, i) => `/tmp/d${i}`);
    for (const [body, code, status = 400] of [
      [{ sessionId: session.id, extra: 1 }, 'unknown_key'],
      [{ sessionId: session.id, dirs: many(41) }, 'invalid_request'],
      [{ sessionId: session.id, files: many(21) }, 'invalid_request'],
      [{ sessionId: session.id, dirs: ['relative/path'] }, 'invalid_request'],
      [{ sessionId: session.id, dirs: ['/a\0b'] }, 'invalid_request'],
      [{ sessionId: session.id, files: ['/' + 'x'.repeat(4096)] }, 'invalid_request'],
      [{ sessionId: session.id, dirs: '/tmp' }, 'invalid_request'],
      [{ sessionId: session.id, dirs: [42] }, 'invalid_request'],
      [{ dirs: ['/tmp'] }, 'invalid_request'],
      [{ sessionId: '', dirs: ['/tmp'] }, 'invalid_request'],
      [{ sessionId: 's'.repeat(201), dirs: ['/tmp'] }, 'invalid_request'],
      [{ sessionId: 123, dirs: ['/tmp'] }, 'invalid_request'],
      [[session.id], 'invalid_request'],
      [{ sessionId: 'nobody', dirs: ['/tmp'] }, 'unknown_session', 404],
    ]) {
      const answer = await call(body);
      assert.equal(answer.status, status, JSON.stringify(body).slice(0, 80));
      assert.equal(answer.json.error, code, JSON.stringify(body).slice(0, 80));
    }
    assert.equal((await call(null, { raw: Buffer.from('{nope') })).status, 400);
    assert.equal((await call(null, { raw: Buffer.from('x=1'), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
    assert.equal((await call({ sessionId: session.id, dirs: ['/' + 'y'.repeat(40 * 1024)] })).status, 413);
    assert.equal((await call({ sessionId: session.id, dirs: many(40), files: many(20) })).status, 200, 'the limits themselves pass');
  });
});

test('POST /api/files/git: one run per session; a hung call keeps it busy until it is back', async (t) => {
  await withServer(t, async ({ server, session, cwd, call }) => {
    let release;
    const hung = new Promise((r) => { release = r; });
    server.gitContextOptions = { budgetMs: 120, classify: () => hung };
    const [first, second] = await Promise.all([call({ sessionId: session.id, dirs: [cwd] }), call({ sessionId: session.id, dirs: [cwd] })]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 503], 'two at once: one runs, one is turned away');
    const busy = first.status === 503 ? first : second, ran = first.status === 200 ? first : second;
    assert.equal(busy.json.error, 'busy'); assert.equal(busy.json.retry, true);
    assert.equal(ran.json.partial, true, 'the run ended at the ceiling');
    const again = await call({ sessionId: session.id, dirs: [cwd] });
    assert.equal(again.status, 503, 'the abandoned call still holds the session');
    release(null);
    await new Promise((r) => setTimeout(r, 20));
    server.gitContextOptions = null;
    const after = await call({ sessionId: session.id, dirs: [cwd] });
    assert.equal(after.status, 200); assert.equal(after.json.partial, false);
    assert.equal(after.json.dirs[cwd].self.root, cwd);
  });
});
