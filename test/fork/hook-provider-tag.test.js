const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');
const { grokProvider } = require('../../src/fork/grok-provider');
const { claudeProvider } = require('../../src/claude-provider');
const grokHooks = require('../../src/fork/grok-hooks');

const HELPER = join(__dirname, '../../src/codex-hook.js');

// A Grok hook as Grok runs it: the helper with its route and provider tag, in the environment of whichever
// CliDeck session the `grok` process was started from.
function runHook(args, env, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, ...args], { env: { PATH: process.env.PATH, ...env } });
    child.on('error', reject);
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(payload));
  });
}

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-hook-tag-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const { port } = await server.listen();
  const make = (id, provider, hookToken) => {
    const session = { id, closed: false, provider, hookToken, cwd: '/tmp', launchOptions: {}, hooks: [], recorded: [],
      handleHook(route, payload) { this.hooks.push([route, payload]); },
      recordResumeMetadata(metadata) { this.recorded.push(metadata); },
      close() { this.closed = true; }, waitForClose: () => Promise.resolve() };
    server.sessions.set(id, session);
    return session;
  };
  const envOf = (session) => ({ CLIDECK_PORT: String(port), CLIDECK_NEXT_SESSION_ID: session.id, CLIDECK_HOOK_TOKEN: session.hookToken || '' });
  return { server, make, envOf };
}

const grokStop = { hookEventName: 'Stop', sessionId: '00000000-0000-0000-0000-0000000000aa', last_assistant_message: 'GROK ANSWER' };

test('a Grok hook posted from inside a Claude, Antigravity or shell session changes nothing there', async (t) => {
  const { server, make, envOf } = await fixture(t);
  const claude = make('claude-1', claudeProvider, 'claude-token');
  const agy = make('agy-1', { id: 'antigravity' }, 'agy-token');
  const shell = make('shell-1', { id: 'shell' });
  const persisted = [];
  server.persistence.recordResumeMetadata = (...args) => persisted.push(args);
  for (const session of [claude, agy, shell]) {
    assert.equal(await runHook(['stop', 'grok'], envOf(session), grokStop), 0);
    assert.deepEqual(session.hooks, [], session.id);
    assert.deepEqual(session.recorded, [], session.id);
  }
  assert.deepEqual(persisted, []);
});

test('the same hook reaches a Grok session, and untagged hooks of other providers still reach theirs', async (t) => {
  const { make, envOf } = await fixture(t);
  const grok = make('grok-1', grokProvider, 'grok-token');
  const claude = make('claude-2', claudeProvider, 'claude-token');
  assert.equal(await runHook(['stop', 'grok'], envOf(grok), grokStop), 0);
  assert.equal(grok.hooks.length, 1);
  assert.equal(grok.hooks[0][0], 'stop');
  assert.equal(await runHook(['stop'], envOf(claude), { session_id: 'x' }), 0);
  assert.equal(claude.hooks.length, 1);
});

test('installed Grok hook commands name the provider, and an install without the tag is not complete', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clideck-grok-tag-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  grokHooks.install(root, { helperPath: HELPER });
  assert.equal(grokHooks.complete(root), true);
  const { readFileSync, writeFileSync } = require('fs');
  const path = grokHooks.configPath(root);
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll(' grok"', '"'));
  assert.equal(grokHooks.complete(root), false);
  grokHooks.install(root, { helperPath: HELPER });
  assert.equal(grokHooks.complete(root), true);
});
