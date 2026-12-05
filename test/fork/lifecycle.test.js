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
