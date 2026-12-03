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
  const response = await fetch(`${httpUrl}/api/session/backup`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.sessions.map(s => s.id), ['agent']);
});
