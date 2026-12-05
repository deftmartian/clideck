const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { AgentSession } = require('../../src/session');
const { HeadlessServer, installShutdownHandlers } = require('../../src/server');
const { guardListener, installCrashHandlers, settleWithin } = require('../../src/fork/lifecycle');

function hupIgnoringProvider() {
  return {
    id: 'test-hup', command: 'sh',
    createLaunch: () => ({ command: 'sh', args: ['-c', 'trap "" HUP; echo ready; exec sleep 30'] }),
  };
}

test('a process that ignores SIGHUP is escalated to SIGKILL and the session closes', async () => {
  const session = new AgentSession({
    provider: hupIgnoringProvider(), port: 4100, cwd: tmpdir(), killGraceMs: 150,
  });
  session.start();
  const pid = session.terminal.pid;
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));   // let sh install its trap
    session.killTerminal();
    const closed = await settleWithin(session.waitForClose(), 4000);
    assert.equal(closed, true, 'the session must close although SIGHUP is ignored');
    assert.equal(session.closed, true);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

test('a session that never reports an exit is closed after the reap wait', async () => {
  const session = new AgentSession({ provider: hupIgnoringProvider(), port: 4100, cwd: tmpdir(), killGraceMs: 20, killReapMs: 30 });
  const calls = [];
  session.terminal = { pid: 1, kill: (signal) => calls.push(signal || 'SIGHUP'), write() {} };
  session.killTerminal();
  await settleWithin(session.waitForClose(), 3000);
  assert.deepEqual(calls, ['SIGHUP', 'SIGKILL']);
  assert.equal(session.closed, true);
});

test('a clean exit clears the escalation timer', async () => {
  const session = new AgentSession({ provider: hupIgnoringProvider(), port: 4100, cwd: tmpdir(), killGraceMs: 50 });
  const calls = [];
  session.terminal = { pid: 1, kill: (signal) => calls.push(signal || 'SIGHUP'), write() {} };
  session.killTerminal();
  session.handleExit(0, null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(calls, ['SIGHUP']);
  assert.equal(session.forceKill, null);
});

test('server shutdown is bounded when a session never closes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-lifecycle-shutdown-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0, shutdownWaitMs: 100 });
  await server.listen();
  server.sessions.set('stuck', { id: 'stuck', close() {}, waitForClose: () => new Promise(() => {}) });
  try {
    const started = Date.now();
    await server.close();
    assert.ok(Date.now() - started < 3000);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('startSession kills the PTY when start() throws after the spawn', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-lifecycle-start-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const kills = [];
  const original = AgentSession.prototype.start;
  AgentSession.prototype.start = function start() {
    this.terminal = { pid: 1, kill: () => kills.push('kill'), write() {}, onData() {}, onExit() {} };
    throw new Error('listener failed');
  };
  try {
    assert.throws(() => server.startSession({
      provider: hupIgnoringProvider(), cwd: dataDir, port: 4100,
    }, false, {}, true), /listener failed/);
    assert.deepEqual(kills, ['kill']);
    assert.equal(server.sessions.size, 0);
  } finally {
    AgentSession.prototype.start = original;
    server.persistence.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('crash handlers flush persistence and exit non-zero; rejections only log', () => {
  const calls = [];
  const server = { persistence: { flush: () => calls.push('flush'), close: () => calls.push('close') },
    serverLock: { release: () => calls.push('release') } };
  const runtime = new EventEmitter();
  runtime.exit = (code) => calls.push(`exit:${code}`);
  const logs = [];
  installCrashHandlers(server, runtime, (line) => logs.push(line));
  runtime.emit('unhandledRejection', new Error('stray'));
  assert.deepEqual(calls, []);
  runtime.emit('uncaughtException', new Error('boom'));
  assert.deepEqual(calls, ['flush', 'close', 'release', 'exit:1']);
  assert.equal(logs.length, 2);
});

test('shutdown handlers cover SIGHUP and the crash handlers', () => {
  const runtime = new EventEmitter();
  runtime.exit = () => {};
  installShutdownHandlers({ close: () => Promise.resolve(), persistence: {}, serverLock: null }, runtime);
  assert.equal(runtime.listenerCount('SIGHUP'), 1);
  assert.equal(runtime.listenerCount('uncaughtException'), 1);
});

test('a throwing event listener is contained', () => {
  const logs = [];
  const guarded = guardListener(() => { throw new Error('disk full'); }, 'session event', (line) => logs.push(line));
  assert.doesNotThrow(() => guarded({ type: 'output' }));
  assert.match(logs[0], /session event failed: disk full/);
});

const fsp = require('node:fs/promises');
const { SessionArchive } = require('../../src/session-archive');

async function archiveFixture(t) {
  const root = await fsp.mkdtemp(join(tmpdir(), 'clideck-archive-fork-'));
  const archive = new SessionArchive({ dataDir: root, pollMs: 60_000, onStatus() {} });
  t.after(async () => { await archive.close(); await fsp.rm(root, { recursive: true, force: true }); });
  return { root, archive, directory: join(root, 'archive'), session: {} };
}

test('an Antigravity hook with no handle does not pause archiving', async (t) => {
  const f = await archiveFixture(t);
  f.archive.configure({ enabled: true, directory: f.directory });
  await f.archive.flush();
  f.archive.start(f.session, { sessionId: 's', name: 'S', projectId: 'p', projectName: 'P', provider: 'antigravity',
    profileRoot: '', nativeId: '', transcriptPath: '' });
  await f.archive.flush();
  f.archive.hook(f.session, 'session-start', { conversationId: 'bad' }, null);
  await f.archive.flush();
  assert.equal(f.archive.state, 'recording');
});

test('the archive serializes nothing while it is off or paused', () => {
  const archive = new SessionArchive({ dataDir: tmpdir(), onStatus() {} });
  let stringified = 0;
  const payload = { toJSON() { stringified += 1; return {}; } };
  archive.event({}, { type: 'agent.update', text: payload });
  archive.hook({}, 'start', payload, {});
  assert.equal(stringified, 0);
});

test('a poll requested while archiving is off cannot block polling after it is re-enabled', async (t) => {
  const f = await archiveFixture(t);
  f.archive.configure({ enabled: true, directory: f.directory });
  await f.archive.flush();
  // Turn it off and ask for a poll before the configure job has run: the work is dropped.
  f.archive.configure({ enabled: false, directory: f.directory });
  f.archive.poll();
  await f.archive.flush();
  f.archive.configure({ enabled: true, directory: f.directory });
  await f.archive.flush();
  assert.equal(f.archive.pollPending, false);
});

const { PromptCoordinator } = require('../../src/prompt-coordinator');

test('a question comes off the screen when the asking CLI goes away', async () => {
  const events = [];
  const coordinator = new PromptCoordinator((event) => events.push(event), { createId: () => 'q1' });
  const caller = new EventEmitter();
  caller.writableEnded = false;
  const pending = coordinator.prompt('s', { question: 'Ok?' }, 60_000, caller);
  caller.emit('close');   // connection dropped before any reply
  assert.deepEqual(await pending, { ok: false, error: 'cancelled' });
  assert.deepEqual(events.map((event) => event.type), ['prompt.show', 'prompt.resolved']);
  assert.equal(coordinator.active.size, 0);
  assert.equal(caller.listenerCount('close'), 0);
});

test('a normal reply is not cancelled by the close that follows it', async () => {
  const coordinator = new PromptCoordinator(() => {}, { createId: () => 'q2' });
  const caller = new EventEmitter();
  caller.writableEnded = false;
  const pending = coordinator.prompt('s', { question: 'Ok?' }, 60_000, caller);
  assert.equal(coordinator.answer('q2', 'yes'), true);
  caller.writableEnded = true;
  caller.emit('close');
  assert.deepEqual(await pending, { ok: true, value: 'yes' });
  assert.equal(caller.listenerCount('close'), 0);
});

const { AgentErrors } = require('../../src/agent-errors');
const { UserNotifications } = require('../../src/user-notifications');

function brokenStore(t, make) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-store-fork-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = make(dir);
  const fs = require('node:fs');
  return {
    dir, store,
    breakDisk: () => fs.chmodSync(dir, 0o500),   // writes fail
    fixDisk: () => fs.chmodSync(dir, 0o700),
  };
}

test('one failed save does not disable the notification store, and leaves no unsaved row', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const f = brokenStore(t, (dir) => new UserNotifications({ dataDir: dir }));
  f.breakDisk();
  assert.throws(() => f.store.add('s1', 'first'), /Cannot save/);
  assert.equal(f.store.rows.length, 0);
  f.fixDisk();
  const row = f.store.add('s1', 'second');
  assert.equal(f.store.snapshot().error, undefined);
  assert.deepEqual(f.store.rows.map((value) => value.id), [row.id]);
});

test('deleting a session removes its notices and rate-limit entries', (t) => {
  const f = brokenStore(t, (dir) => new UserNotifications({ dataDir: dir }));
  f.store.add('gone', 'one');
  f.store.add('kept', 'two');
  f.store.removeSession('gone');
  assert.deepEqual(f.store.rows.map((value) => value.sessionId), ['kept']);
  assert.equal(f.store.limits.has('gone'), false);
});

test('the agent-error store resumes after a failed save once a save works', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const f = brokenStore(t, (dir) => new AgentErrors({ dataDir: dir, deliver: async () => ({ state: 'sent' }) }));
  const notice = { key: 'k1', sessionId: 's', operation: 'op', text: 'x' };
  f.breakDisk();
  assert.throws(() => f.store.report(notice), /Cannot save/);
  assert.match(f.store.error, /Cannot save/);
  f.fixDisk();
  assert.equal(f.store.report({ ...notice, key: 'k2' }), true);
  assert.equal(f.store.error, '');
  assert.equal(JSON.parse(require('node:fs').readFileSync(f.store.path, 'utf8')).records.length, 2);
});

const { appendFileSync, writeFileSync } = require('node:fs');
const { createCodexTurnReader } = require('../../src/codex-turns');
const { TranscriptStore } = require('../../src/transcript-store');

test('a Codex task_complete over 256 KiB is still seen, and a throwing listener loses nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-codex-fork-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rollout.jsonl');
  writeFileSync(path, '');
  const seen = [];
  const read = createCodexTurnReader(path, (event) => {
    seen.push(event.turn_id);
    if (event.turn_id === 'a') throw new Error('listener failed');
  });
  const line = (type, turn_id, extra = {}) => `${JSON.stringify({ type: 'event_msg', payload: { type, turn_id, ...extra } })}\n`;
  appendFileSync(path, line('task_started', 'a') + line('task_complete', 'big', { last_agent_message: 'x'.repeat(1024 * 1024) })
    + line('task_started', 'c'));
  for (let i = 0; i < 20 && read(); i += 1);
  assert.deepEqual(seen, ['a', 'big', 'c']);
});

test('getTurns without maxChars reads backwards and returns the same turns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-transcript-fork-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TranscriptStore({ dataDir: dir, validIds: ['s'] });
  for (let i = 0; i < 400; i += 1) {
    store.append('s', i % 2 ? 'agent' : 'user', `turn ${i} ${'y'.repeat(2000)}`);
  }
  const turns = store.getTurns('s', 3);
  assert.deepEqual(turns.map((turn) => turn.text.slice(0, 8)), ['turn 397', 'turn 398', 'turn 399']);
  assert.deepEqual(turns.map((turn) => turn.role), ['agent', 'user', 'agent']);
});

test('paging back over one very large entry does not go quadratic', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-transcript-huge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TranscriptStore({ dataDir: dir, validIds: ['s'] });
  store.append('s', 'user', 'first');
  store.append('s', 'agent', 'z'.repeat(48 * 1024 * 1024));
  const started = Date.now();
  const page = store.getPage('s', undefined, 5);
  assert.equal(page.turns.length, 2);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

const { readFileSync } = require('node:fs');
const { SessionPersistence } = require('../../src/persistence');

test('autosave rewrites only history that changed and drops closed or merely read tails', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-history-fork-'));
  const p = new SessionPersistence({ dataDir: dir, debounceMs: 60_000 });
  t.after(() => { p.close(); rmSync(dir, { recursive: true, force: true }); });
  const make = (id) => ({ id, provider: { id: 'shell' }, name: id, cwd: dir, cols: 80, rows: 24 });
  p.register(make('a'));
  p.register(make('b'));
  p.appendHistory('a', 'alpha');
  p.appendHistory('b', 'bravo');
  p.flush();
  const fileA = p.historyPath('a');
  writeFileSync(fileA, 'SENTINEL');   // a clean tail must not be rewritten by the next autosave
  p.appendHistory('b', ' more');
  p.flush();
  assert.equal(readFileSync(fileA, 'utf8'), 'SENTINEL');
  assert.equal(readFileSync(p.historyPath('b'), 'utf8'), 'bravo more');

  p.markClosed({ id: 'b', cols: 80, rows: 24 });
  assert.equal(p.history.has('b'), false, 'a closed session keeps no tail in memory');
  assert.equal(p.historyTail('b'), 'bravo more');
  assert.equal(p.history.has('b'), false, 'reading a dormant history does not pin it');
  p.appendHistory('b', '!');
  assert.equal(p.historyTail('b'), 'bravo more!');
});

const { spawn } = require('node:child_process');
const { ServerLock } = require('../../src/server-lock');
const { lockOwnerReplaced, processStartMs } = require('../../src/fork/lock-owner');

test('a stale lock whose pid was reused by another process is taken over', async (t) => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.once('spawn', resolve));
  const started = processStartMs(child.pid);
  if (started === null) return t.skip('this platform cannot report a process start time');
  assert.ok(Math.abs(started - Date.now()) < 5000, 'the start time is the real one');

  const dir = mkdtempSync(join(tmpdir(), 'clideck-lock-fork-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stale = { pid: child.pid, url: 'http://127.0.0.1:1', startedAt: new Date(Date.now() - 3_600_000).toISOString() };
  require('node:fs').writeFileSync(join(dir, 'server.lock'), JSON.stringify(stale));
  const lock = new ServerLock({ dataDir: dir });
  const acquired = lock.acquire({ host: '127.0.0.1', port: 0, url: 'http://127.0.0.1:0' });
  assert.equal(acquired.ok, true, 'a process that started after the lock cannot own it');
  lock.release();

  // A genuine owner (it started before it wrote the lock) still blocks a second engine.
  require('node:fs').writeFileSync(join(dir, 'server.lock'), JSON.stringify({ ...stale, startedAt: new Date().toISOString() }));
  const second = new ServerLock({ dataDir: dir });
  assert.equal(second.acquire({ host: '127.0.0.1', port: 0, url: 'http://127.0.0.1:0' }).ok, false);
});

test('lock ownership is only refuted by a known, later start time', () => {
  const lock = { pid: 7, startedAt: '2026-01-01T00:00:00.000Z' };
  const at = (iso) => () => Date.parse(iso);
  assert.equal(lockOwnerReplaced(lock, at('2026-06-01T00:00:00.000Z')), true);
  assert.equal(lockOwnerReplaced(lock, at('2025-12-31T23:59:59.000Z')), false);
  assert.equal(lockOwnerReplaced(lock, at('2026-01-01T00:00:02.000Z')), false, 'within the tolerance');
  assert.equal(lockOwnerReplaced(lock, () => null), false, 'unknown start time trusts the pid');
  assert.equal(lockOwnerReplaced({ pid: 7 }, at('2026-06-01T00:00:00.000Z')), false, 'no startedAt, no verdict');
});

test('SIGKILL escalation takes the whole process group, including a child that traps HUP', async () => {
  const { leadsProcessGroup } = require('../../src/fork/lifecycle');
  const marker = join(tmpdir(), `clideck-grandchild-${process.pid}-${Date.now()}`);
  const provider = {
    id: 'test-hup-group', command: 'sh',
    createLaunch: () => ({ command: 'sh', args: ['-c', `trap "" HUP; sleep 300 & echo $! > ${marker}; wait`] }),
  };
  const session = new AgentSession({ provider, port: 4100, cwd: tmpdir(), killGraceMs: 150 });
  session.start();
  const pid = session.terminal.pid;
  let child = 0;
  try {
    assert.equal(leadsProcessGroup(pid), true);
    assert.equal(leadsProcessGroup(1), false);
    for (let i = 0; i < 100 && !child; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      try { child = Number(require('node:fs').readFileSync(marker, 'utf8')); } catch {}
    }
    assert.ok(child > 1, 'the grandchild started');
    session.killTerminal();
    assert.equal(await settleWithin(session.waitForClose(), 4000), true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    let alive = true;
    try { process.kill(child, 0); } catch { alive = false; }
    assert.equal(alive, false, 'the child that ignores HUP must not survive its session');
  } finally {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { if (child > 1) process.kill(child, 'SIGKILL'); } catch {}
    rmSync(marker, { force: true });
  }
});
