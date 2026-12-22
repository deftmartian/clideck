// Fork, split panes step 4: side shells are plain shells owned by an agent session.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');
const { MAX_SIDE_SHELLS, createSideShell, sideShellsOf } = require('../../src/fork/side-shells');
const { listSessionAgents } = require('../../src/session-agents');

const fixture = "process.stdin.resume();process.stdout.write('READY\\r\\n')";
function agent(server, cwd, name = 'Agent') {
  return server.startSession({ provider: { id: 'fixture-agent', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd, name, cols: 80, rows: 24, port: server.port, projectId: null }, true);
}
async function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-side-shells-'));
  const cwd = join(dataDir, 'project'), moved = join(dataDir, 'moved');
  mkdirSync(cwd); mkdirSync(moved);
  const server = new HeadlessServer({ port: 0, dataDir, cwd, autoSaveMs: 0 });
  const results = [], broadcasts = [];
  const socket = { readyState: 1, send: raw => results.push(JSON.parse(raw)) };
  const broadcast = server.broadcast.bind(server);
  server.broadcast = event => { broadcasts.push(event); broadcast(event); };
  const { httpUrl } = await server.listen();
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { server, dataDir, cwd, moved, results, broadcasts, socket, httpUrl };
}
// Throws on timeout, so a call whose result nobody checks can no longer pass silently.
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 20)); } throw new Error(`timed out after ${ms} ms: ${fn}`); };

test('a side shell is owned by its agent session, starts in its folder, and is capped at four', async t => {
  const { server, cwd, moved, results, socket, broadcasts } = await setup(t);
  const parent = agent(server, cwd);
  server.persistence.update(parent.id, { shellCwd: moved });
  const shell = createSideShell(server, socket, { sideOf: parent.id, cols: 70, rows: 20 });
  assert.ok(shell && shell.sideOf === parent.id);
  assert.equal(shell.cwd, moved, 'starts where the parent is');
  assert.equal(shell.provider.id, 'shell');
  assert.equal(shell.snapshot().sideOf, parent.id, 'session.created names its owner');
  assert.equal(server.persistence.get(shell.id).sideOf, parent.id, 'ownership is persisted');
  assert.equal(server.dormantSnapshot(server.persistence.get(shell.id)).sideOf, parent.id);
  for (let i = 1; i < MAX_SIDE_SHELLS; i++) assert.ok(createSideShell(server, socket, { sideOf: parent.id }));
  assert.ok(await until(() => broadcasts.filter(e => e.type === 'session.created' && e.sideOf === parent.id).length === MAX_SIDE_SHELLS), 'the live session.created names the owner');
  assert.deepEqual(sideShellsOf(server, parent.id).map(e => e.name), ['Shell 1', 'Shell 2', 'Shell 3', 'Shell 4']);
  assert.equal(createSideShell(server, socket, { sideOf: parent.id }), undefined);
  assert.equal(results.at(-1).code, 'side_shell_limit');
  createSideShell(server, socket, { sideOf: shell.id });
  assert.equal(results.at(-1).code, 'nested_side_shell');
  createSideShell(server, socket, { sideOf: 'no-such-session' });
  assert.equal(results.at(-1).code, 'parent_not_live');
});

test('side shells stay out of agent listings and name checks', async t => {
  const { server, cwd, socket } = await setup(t);
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  const entries = server.persistence.list();
  const caller = { entry: server.persistence.get(parent.id) };
  const listed = listSessionAgents(entries, server.sessions, server.askCoordinator, caller, [], { all: true });
  assert.equal(listed.some(a => a.id === shell.id), false);
  assert.ok(listed.some(a => a.id === parent.id));
  assert.equal(server.findNameConflict(shell.name, { cwd: shell.cwd, projectId: null }), null, 'a user session may reuse "Shell 1"');
});

test('the control message creates a side shell; closing the parent closes and removes them', async t => {
  const { server, cwd, socket, broadcasts } = await setup(t);
  const parent = agent(server, cwd);
  server.handleControl(socket, JSON.stringify({ type: 'session.create', provider: 'shell', sideOf: parent.id }));
  server.handleControl(socket, JSON.stringify({ type: 'session.create', provider: 'shell', sideOf: parent.id }));
  const shells = sideShellsOf(server, parent.id).map(e => e.id);
  assert.equal(shells.length, 2);
  assert.ok(await until(() => broadcasts.some(e => e.type === 'session.created' && e.sideOf === parent.id)), 'session.created names the owner');
  server.handleControl(socket, JSON.stringify({ type: 'session.close', sessionId: parent.id }));
  assert.ok(await until(() => shells.every(id => !server.sessions.has(id))), 'running side shells are closed');
  assert.ok(await until(() => shells.every(id => !server.persistence.get(id))), 'and removed with their parent');
});

test('a parent that exits takes its side shells with it, records and all', async t => {
  const { server, cwd, socket } = await setup(t);
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  parent.close();
  assert.ok(await until(() => !server.sessions.has(shell.id)), 'the side shell closes with its parent');
  assert.ok(await until(() => !server.persistence.get(shell.id)), 'and leaves no unreachable record');
  assert.ok(server.persistence.get(parent.id), 'the parent itself stays, dormant');
});

test('a side shell that exits leaves nothing behind', async t => {
  const { server, cwd, socket, broadcasts } = await setup(t);
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  server.transcriptStore.append(shell.id, 'user', 'ls');
  shell.writeInput('exit\r');
  assert.ok(await until(() => !server.persistence.get(shell.id), 8000), 'its record is removed');
  assert.ok(broadcasts.some(e => e.type === 'session.closed' && e.sessionId === shell.id), 'browsers are told it closed');
  assert.equal(server.transcriptStore.getCache()[shell.id], undefined, 'and its transcript is gone');
});

test('at start, orphaned and non-resuming side shells are removed and never resume', async t => {
  const { server, cwd } = await setup(t);
  const entry = (id, fields) => ({ id, provider: { id: 'shell' }, cwd, cols: 80, rows: 24, ...fields });
  server.persistence.register({ ...entry('parent'), provider: { id: 'codex' } });
  server.persistence.register(entry('orphan', { sideOf: 'gone-parent' }));
  server.persistence.update('orphan', { resumeOnStart: true });
  server.persistence.register(entry('kept', { sideOf: 'parent' }));
  server.persistence.update('kept', { resumeOnStart: true });
  server.persistence.register(entry('stale', { sideOf: 'parent' }));
  const resumed = server.resumeShellsOnStart();
  assert.deepEqual(resumed, ['kept'], 'only the side shell that was running under an existing parent resumes');
  assert.equal(server.persistence.get('orphan'), null, 'an orphan is removed');
  assert.equal(server.persistence.get('stale'), null, 'a side shell that will not resume is removed');
  assert.equal(server.sessions.get('kept').sideOf, 'parent');
});

test('the plugin API: closing a dormant parent cascades; side shells are not listed as sessions', async t => {
  const { server, cwd, socket } = await setup(t);
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  const listed = server.pluginCoreCall('test-plugin', 'getSessions', []);
  assert.ok(listed.some(s => s.sessionId === parent.id || s.id === parent.id));
  assert.equal(listed.some(s => s.sessionId === shell.id || s.id === shell.id), false, 'getSessions leaves side shells out');
  const tasks = server.taskManager.sessions();
  assert.equal(tasks.find(s => s.id === shell.id).name, 'Agent › Shell 1', 'the task manager lists it under its agent');
  // A dormant parent whose side shell is still registered (an engine stop): the plugin removes the parent.
  parent.close();
  await until(() => !server.sessions.has(parent.id));
  server.persistence.register({ id: 'leftover', provider: { id: 'shell' }, cwd, cols: 80, rows: 24, sideOf: parent.id });
  assert.equal(server.pluginCoreCall('test-plugin', 'closeSession', [parent.id]), true);
  assert.equal(server.persistence.get('leftover'), null, 'closeSession cascades to the side shells');
});

test('a side shell cannot start in a folder that is gone', async t => {
  const { server, cwd, results, socket } = await setup(t);
  const parent = agent(server, cwd);
  rmSync(cwd, { recursive: true, force: true });
  assert.equal(createSideShell(server, socket, { sideOf: parent.id }), undefined);
  assert.equal(results.at(-1).code, 'folder_not_found');
  assert.match(results.at(-1).error, /no longer exists/);
});

test('side shells are not archived as sessions', async t => {
  const { server, cwd, socket } = await setup(t);
  const started = [];
  const start = server.archive.start.bind(server.archive);
  server.archive.start = (session, info) => { started.push(session.id); return start(session, info); };
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  await until(() => started.includes(parent.id));
  await new Promise(r => setTimeout(r, 200));
  assert.equal(started.includes(shell.id), false);
});

test('clideck show typed in a side shell opens in the parent session', async t => {
  const { server, cwd, socket, broadcasts, httpUrl } = await setup(t);
  const parent = agent(server, cwd);
  const shell = createSideShell(server, socket, { sideOf: parent.id });
  const response = await fetch(`${httpUrl}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: shell.id, payload: '# from the shell', kind: 'markdown', name: 'Shell note' }) });
  assert.equal(response.status, 200);
  const shown = broadcasts.filter(e => e.type === 'content.show').at(-1);
  assert.equal(shown.sessionId, parent.id);
  assert.equal(shown.reportErrors, undefined, 'typed by the user: render failures are not reported to the agent');
  assert.equal(server.contentStore.get(shown.contentId).sessionId, parent.id);
});

test('side shells running at shutdown resume with their owner after an engine restart', { timeout: 20000 }, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-side-restart-'));
  let second = null;
  t.after(async () => { await second?.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const first = new HeadlessServer({ port: 0, dataDir, cwd: dataDir });
  await first.listen();
  const parent = agent(first, dataDir);
  const shell = createSideShell(first, { readyState: 1, send() {} }, { sideOf: parent.id });
  await until(() => first.persistence.get(shell.id)?.resumeOnStart === true);
  await first.close();
  assert.equal(first.dormantSnapshot(first.persistence.get(shell.id)).resumable, true, 'stopped with the engine: browsers keep its tab');
  second = new HeadlessServer({ port: 0, dataDir, cwd: dataDir });
  await second.listen();
  const resumed = second.resumeShellsOnStart();
  assert.ok(resumed.includes(shell.id), 'the side shell resumes by the plain-shell rule');
  assert.equal(second.sessions.get(shell.id).sideOf, parent.id, 'still owned by the same agent session');
  assert.equal(second.sessions.get(shell.id).snapshot().sideOf, parent.id);
});

test('createSideShell reports spawn_failed cleanly without throwing', async t => {
  const { server, cwd, results, socket } = await setup(t);
  const parent = agent(server, cwd);
  const original = server.startSession.bind(server);
  server.startSession = () => { throw new Error('pty boom'); };
  try {
    assert.equal(createSideShell(server, socket, { sideOf: parent.id }), undefined);
    assert.equal(results.at(-1).type, 'session.create.result');
    assert.equal(results.at(-1).success, false);
    assert.equal(results.at(-1).code, 'spawn_failed');
    assert.match(results.at(-1).error, /pty boom/);
  } finally {
    server.startSession = original;
  }
});

test('side shells stay out of handleAsk, follow parent setSessionProject, and close on dormant deleteProject', async t => {
  const { server, cwd, socket, httpUrl } = await setup(t);
  server.configStore.update({
    projects: [
      { id: 'proj-a', name: 'Alpha', path: cwd, color: '#111', collapsed: false },
      { id: 'proj-b', name: 'Beta', path: cwd, color: '#222', collapsed: false },
    ],
  });
  const parent = agent(server, cwd, 'Parent');
  const shell = createSideShell(server, socket, { sideOf: parent.id });

  // handleAsk excludes side shells from targets and resolution.
  const askRes = await fetch(`${httpUrl}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: shell.id, text: 'hello' }),
  });
  assert.equal(askRes.status, 404);
  const askBody = await askRes.json();
  assert.equal(askBody.error, 'unknown_target');
  assert.equal(askBody.targets.some(item => item.id === shell.id), false);

  // setSessionProject propagates to side shells (live + persisted).
  assert.equal(server.setSessionProject(parent.id, 'proj-a'), true);
  assert.equal(shell.projectId, 'proj-a');
  assert.equal(server.persistence.get(shell.id).projectId, 'proj-a');

  // deleteProject closes side shells of dormant parent sessions even if side shell has different projectId.
  parent.close();
  await until(() => !server.sessions.has(parent.id));
  server.persistence.register({ id: 'dormant-side', provider: { id: 'shell' }, cwd, cols: 80, rows: 24, sideOf: parent.id, projectId: 'proj-b' });
  await server.deleteProject('proj-a');
  assert.equal(server.persistence.get(parent.id), null);
  assert.equal(server.persistence.get('dormant-side'), null);
});

// ---- merged from side-shell-backup.test.js (the keep-list cut); wrapped in a function so its helpers stay private. ----
(() => {
  // Fork: side shells are scratch terminals owned by an agent session. A backup leaves them out, and a restore never
  // turns one into an ordinary session (which would put "Shell 1" in the sidebar).
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { mkdtempSync, mkdirSync, rmSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const { HeadlessServer } = require('../../src/server');
  const { createBackup, parseBackup, restoreBackup } = require('../../src/backup');

  function fixture(t) {
    const dataDir = mkdtempSync(join(tmpdir(), 'clideck-side-backup-'));
    mkdirSync(join(dataDir, 'bundled'));
    const server = new HeadlessServer({ dataDir, port: 0, bundledPluginsDir: join(dataDir, 'bundled') });
    t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
    return server;
  }
  const agent = { id: 'agent', provider: 'codex', name: 'Agent', cwd: '/tmp', cols: 120, rows: 40 };
  const shell = { id: 'agent-shell', provider: 'shell', name: 'Shell 1', cwd: '/tmp', cols: 80, rows: 24, sideOf: 'agent' };

  test('a backup round trip leaves side shells out', (t) => {
    const source = fixture(t), target = fixture(t);
    source.persistence.importMissing([agent, shell]);
    assert.equal(source.persistence.get('agent-shell').sideOf, 'agent', 'setup: the side shell is owned');
    const backup = createBackup(source, {});
    assert.deepEqual(backup.sessions.map(s => s.id), ['agent'], 'the backup holds the agent session only');
    const result = restoreBackup(target, backup, { settings: [], projects: [], sessions: ['agent'] });
    assert.equal(result.restored.sessions, 1);
    assert.deepEqual(target.persistence.list().map(e => e.id), ['agent']);
  });

  test('a backup file that still lists a side shell restores without it', (t) => {
    const target = fixture(t);
    const file = { format: 'clideck-session-backup', version: 1, createdAt: '2026-12-02T00:00:00.000Z', projects: [], sessions: [agent, shell] };
    const parsed = parseBackup(file);
    assert.deepEqual(parsed.sessions.map(s => s.id), ['agent']);
    assert.throws(() => restoreBackup(target, file, { settings: [], projects: [], sessions: ['agent-shell'] }), /not in this backup/);
    restoreBackup(target, file, { settings: [], projects: [], sessions: ['agent'] });
    assert.equal(target.persistence.get('agent-shell'), null, 'never an ordinary session');
  });

  test('the session backup download leaves side shells out', async (t) => {
    const server = fixture(t);
    server.persistence.importMissing([agent, shell]);
    const { httpUrl } = await server.listen();
    const response = await fetch(`${httpUrl}/api/session/backup`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ browser: {} }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.sessions.map(s => s.id), ['agent']);
  });
})();
