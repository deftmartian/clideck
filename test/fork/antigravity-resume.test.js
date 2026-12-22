'use strict';
// Fork: Antigravity (agy) resume on upstream's per-launch hooks: the launch keeps a launcher's own conversation pick,
// handles are checked before use, and the global hook older fork releases installed is removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, chmodSync, statSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { removeOldAntigravityHook } = require('../../src/fork/antigravity-hooks');
const { getProvider } = require('../../src/providers');
const { resolveResume } = require('../../src/resume-diagnostics');
const { HeadlessServer } = require('../../src/server');

const tempRoot = () => mkdtempSync(join(tmpdir(), 'clideck-agy-hooks-'));
const read = (root) => JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8'));
const OLD = { SessionStart: [{ type: 'command', timeout: 5,
  command: '[ -x "/n/node" ] && [ -f "/h/codex-hook.js" ] || exit 0; exec "/n/node" "/h/codex-hook.js" session-start antigravity' }] };

test('the old global hook is removed once, through a symlink, keeping the mode and the user\'s own hooks', () => {
  const root = tempRoot();
  try {
    const mine = { 'lint-checker': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] } };
    writeFileSync(join(root, 'real.json'), JSON.stringify({ ...mine, clideck: OLD })); chmodSync(join(root, 'real.json'), 0o640);
    symlinkSync(join(root, 'real.json'), join(root, 'hooks.json'));
    assert.equal(removeOldAntigravityHook({ configRoot: root }).changed, true);
    assert.deepEqual(read(root), mine);
    assert.equal(lstatSync(join(root, 'hooks.json')).isSymbolicLink(), true, 'the link is kept');
    assert.equal(statSync(join(root, 'real.json')).mode & 0o777, 0o640);
    assert.equal(removeOldAntigravityHook({ configRoot: root }).changed, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a missing, unreadable or user-written hooks.json is left alone', () => {
  const root = tempRoot();
  try {
    assert.equal(removeOldAntigravityHook({ configRoot: root }).changed, false);
    assert.equal(existsSync(join(root, 'hooks.json')), false, 'nothing is created');
    for (const text of ['{ not json', '[1,2]', JSON.stringify({ clideck: { SessionStart: [{ command: 'echo mine' }] } }),
      JSON.stringify({ clideck: { ...OLD, Stop: [{ command: 'echo mine' }] } })]) {
      writeFileSync(join(root, 'hooks.json'), text);
      assert.notEqual(removeOldAntigravityHook({ configRoot: root }).changed, true);
      assert.equal(readFileSync(join(root, 'hooks.json'), 'utf8'), text);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('launch resumes by conversation id, keeps a launcher that picks its own, and cleans up its files', () => {
  const agy = getProvider('antigravity'), dataDir = tempRoot();
  const launch = (options) => agy.createLaunch({ hookToken: 'tok', dataDir, ...options });
  const conversation = (args) => args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;
  try {
    const first = launch({ resumeHandle: 'abcdefgh' });
    assert.equal(conversation(first.args), 'abcdefgh');
    assert.deepEqual(first.env, { CLIDECK_HOOK_TOKEN: 'tok' });
    assert.equal(readdirSync(join(dataDir, 'launches')).length, 1);
    first.cleanup();
    assert.equal(readdirSync(join(dataDir, 'launches')).length, 0);
    assert.equal(conversation(launch({}).args), null);
    assert.equal(conversation(launch({ resumeHandle: 'abcdefgh', extraArgs: ['--dangerously-skip-permissions'] }).args), 'abcdefgh');
    for (const pick of [['-c'], ['--continue'], ['-r', 'x'], ['--resume=x'], ['--conversation', 'x']]) {
      assert.equal(conversation(launch({ resumeHandle: 'abcdefgh', extraArgs: pick }).args), null, pick.join(' '));
    }
    assert.equal(conversation(launch({ command: 'agy -c', resumeHandle: 'abcdefgh' }).args), null);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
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
