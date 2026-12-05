// Fork: Antigravity (agy) resume. agy's SessionStart hook reports the conversation id; CliDeck installs one named
// hook (`clideck`) in agy's global hooks.json and relaunches with --conversation <id>.
const test = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } = require('fs');
const { spawnSync } = require('child_process');
const { tmpdir } = require('os');
const { join } = require('path');
const { ensureAntigravityHooks, HOOK_NAME } = require('../../src/fork/antigravity-hooks');
const { getProvider } = require('../../src/providers');
const { resolveResume } = require('../../src/resume-diagnostics');
const { HeadlessServer } = require('../../src/server');

const tempRoot = () => mkdtempSync(join(tmpdir(), 'clideck-agy-hooks-'));
const read = (root) => JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8'));

test('installs one clideck SessionStart hook, private, and only rewrites when it changes', () => {
  const root = tempRoot();
  try {
    assert.deepEqual(ensureAntigravityHooks({ configRoot: root, nodePath: '/n/node', helperPath: '/h/codex-hook.js' }), { changed: true, path: join(root, 'hooks.json') });
    const hooks = read(root);
    assert.deepEqual(Object.keys(hooks), [HOOK_NAME]);
    assert.deepEqual(hooks.clideck.SessionStart, [{ type: 'command', timeout: 5,
      command: '[ -x "/n/node" ] && [ -f "/h/codex-hook.js" ] || exit 0; exec "/n/node" "/h/codex-hook.js" session-start antigravity' }]);
    assert.equal(statSync(join(root, 'hooks.json')).mode & 0o777, 0o600);
    assert.equal(ensureAntigravityHooks({ configRoot: root, nodePath: '/n/node', helperPath: '/h/codex-hook.js' }).changed, false);
    assert.equal(ensureAntigravityHooks({ configRoot: root, nodePath: '/n/node', helperPath: '/new/codex-hook.js' }).changed, true, 'a new install path updates it');
    assert.match(read(root).clideck.SessionStart[0].command, /\/new\/codex-hook\.js/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("keeps the user's own named hooks and never overwrites a file it can't parse", () => {
  const root = tempRoot();
  try {
    const mine = { 'lint-checker': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] } };
    writeFileSync(join(root, 'hooks.json'), JSON.stringify(mine)); chmodSync(join(root, 'hooks.json'), 0o640);
    ensureAntigravityHooks({ configRoot: root });
    const merged = read(root);
    assert.deepEqual(merged['lint-checker'], mine['lint-checker']);
    assert.ok(merged.clideck);
    assert.equal(statSync(join(root, 'hooks.json')).mode & 0o777, 0o640, 'an existing mode is kept');
    for (const bad of ['{ not json', '[1,2]']) {
      writeFileSync(join(root, 'hooks.json'), bad);
      assert.ok(ensureAntigravityHooks({ configRoot: root }).error);
      assert.equal(readFileSync(join(root, 'hooks.json'), 'utf8'), bad, 'left alone');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('launch resumes by conversation id, keeps a launcher that picks its own, and installs only for real launches', () => {
  const agy = getProvider('antigravity'), root = tempRoot();
  try {
    assert.deepEqual(agy.createLaunch({ antigravityConfigRoot: root }), { command: 'agy', args: [] });
    assert.deepEqual(agy.createLaunch({ resumeHandle: 'abcdefgh', antigravityConfigRoot: root }), { command: 'agy', args: ['--conversation', 'abcdefgh'] });
    assert.equal(existsSync(join(root, 'hooks.json')), false);
    const launch = agy.createLaunch({ hookToken: 'tok', resumeHandle: '0b7c9e2a-5d41-4c1e-9a3f-6e8d2b1c4f70', antigravityConfigRoot: root });
    assert.deepEqual(launch.args, ['--conversation', '0b7c9e2a-5d41-4c1e-9a3f-6e8d2b1c4f70']);
    assert.deepEqual(launch.env, { CLIDECK_HOOK_TOKEN: 'tok' });
    assert.ok(read(root).clideck, 'a real launch installs the hook');
    for (const pick of [['-c'], ['--continue'], ['-r', 'x'], ['--resume=x'], ['--conversation', 'x']]) {
      assert.deepEqual(agy.createLaunch({ hookToken: 'tok', resumeHandle: 'abcdefgh', extraArgs: pick, antigravityConfigRoot: root }).args, [], pick.join(' '));
    }
    assert.deepEqual(agy.createLaunch({ hookToken: 'tok', command: 'agy -c', resumeHandle: 'abcdefgh', antigravityConfigRoot: root }).args, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resume metadata comes from conversationId; a handle stays optional', () => {
  const agy = getProvider('antigravity');
  assert.deepEqual(agy.resumeMetadata({ conversationId: '0b7c9e2a-5d41-4c1e-9a3f-6e8d2b1c4f70', transcriptPath: '/t.jsonl' }),
    { handle: '0b7c9e2a-5d41-4c1e-9a3f-6e8d2b1c4f70', transcriptPath: '/t.jsonl' });
  for (const bad of [{}, { conversationId: '' }, { conversationId: 'x y' }, { conversationId: '../etc' }]) assert.equal(agy.resumeMetadata(bad), null);
  assert.equal(resolveResume(agy, { name: 'A' }).ok, true, 'no handle: a fresh agy, as before');
  assert.deepEqual([resolveResume(agy, { resumeHandle: 'abcdefgh' }).resumed, resolveResume(agy, { resumeHandle: 'abcdefgh' }).handle], [true, 'abcdefgh']);
});

test('the engine records the handle from an agy hook with the launch token, and ignores one without', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-agy-route-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  try {
    await server.listen();
    const session = { id: 'agy-1', provider: getProvider('antigravity'), hookToken: 'launch-token', cwd: dataDir, cols: 80, rows: 24,
      handleHook() {}, recordResumeMetadata(meta) { this.meta = meta; } };
    server.sessions.set(session.id, session);
    server.persistence.register({ id: session.id, provider: { id: 'antigravity' }, cwd: dataDir, cols: 80, rows: 24 });
    const post = (token) => fetch(`http://127.0.0.1:${server.port}/hooks/agy-1/session-start`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { 'X-Clideck-Launch': token }) },
      body: JSON.stringify({ conversationId: '7f3e1a9c-2b6d-4e80-b5c4-1d9a8e7f6c52', transcriptPath: '/t.jsonl', hookEventName: 'SessionStart' }) });
    assert.equal((await post('')).status, 204);
    assert.equal((await post('another-launch')).status, 204);
    assert.equal(session.meta, undefined, 'no token or another launch\'s token: ignored');
    assert.equal((await post('launch-token')).status, 204);
    assert.equal(session.meta.handle, '7f3e1a9c-2b6d-4e80-b5c4-1d9a8e7f6c52');
    assert.equal(server.persistence.list().find((entry) => entry.id === 'agy-1').resumeHandle, '7f3e1a9c-2b6d-4e80-b5c4-1d9a8e7f6c52');
  } finally { server.sessions.clear(); await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test('the hook command is a silent no-op when its install is gone or it runs outside CliDeck', () => {
  const root = tempRoot();
  try {
    const run = (helperPath, env) => {
      ensureAntigravityHooks({ configRoot: root, helperPath });
      return spawnSync('sh', ['-c', read(root).clideck.SessionStart[0].command], { input: '{"conversationId":"abcdefgh"}', env, encoding: 'utf8', timeout: 5000 });
    };
    const gone = run(join(root, 'missing', 'codex-hook.js'), { PATH: process.env.PATH });
    assert.deepEqual([gone.status, gone.stdout, gone.stderr], [0, '', ''], 'a removed install exits 0 quietly');
    const outside = run(join(__dirname, '..', '..', 'src', 'codex-hook.js'), { PATH: process.env.PATH });
    assert.deepEqual([outside.status, outside.stdout, outside.stderr], [0, '', ''], 'outside CliDeck (no session env) exits 0 quietly');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a symlinked hooks.json is updated through the link', () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, 'real.json'), '{"mine":{}}\n');
    symlinkSync(join(root, 'real.json'), join(root, 'hooks.json'));
    ensureAntigravityHooks({ configRoot: root });
    assert.equal(lstatSync(join(root, 'hooks.json')).isSymbolicLink(), true, 'the link is kept');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, 'real.json'), 'utf8'))), ['mine', 'clideck']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a launcher with its own flags (agy --dangerously-skip-permissions) still resumes', () => {
  const root = tempRoot();
  try {
    const launch = getProvider('antigravity').createLaunch({ hookToken: 'tok', resumeHandle: 'abcdefgh', extraArgs: ['--dangerously-skip-permissions'], antigravityConfigRoot: root });
    assert.deepEqual(launch.args, ['--conversation', 'abcdefgh']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
