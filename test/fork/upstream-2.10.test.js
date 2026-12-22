'use strict';
// Fork: places where the fork's features meet upstream 2.8-2.10 (automatic clears, late replies, per-session models).
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { AgentSession } = require('../../src/session');
const { HeadlessServer } = require('../../src/server');
const { getProvider } = require('../../src/providers');

const claude = () => {
  const session = new AgentSession({ provider: getProvider('claude-code'), port: 4100 });
  session.writes = [];
  session.terminal = { write: (data) => session.writes.push(data), kill() {} };
  session.status = 'idle';
  return session;
};

test('an attachment draft is refused while a clear is in flight, so no frame is replayed out of order', () => {
  const session = claude(), frame = (text) => `\x1b[200~${text}\x1b[201~`;
  session.pendingSubmission = { reset: true, resolve() {} };
  assert.equal(session.writeAttachmentDraft([frame('a.png'), frame('b.png')], true, { fromUser: true }), false);
  assert.deepEqual(session.writes, []);
  session.pendingSubmission = null;
  assert.equal(session.writeAttachmentDraft([frame('a.png')], true, { fromUser: true }), true);
  session.handleExit(0, null);
});

test('an idle notification before the start hook does not fail the turn that was just sent', () => {
  const session = claude(), failed = [];
  session.on('event', (event) => { if (event.type === 'turn.failed') failed.push(event.error); });
  session.sendPrompt('hello');
  session.handleHook('idle', { notification_type: 'idle_prompt' });
  assert.deepEqual(failed, []);
  session.handleHook('start', { prompt: 'hello' });
  session.handleHook('idle', { notification_type: 'idle_prompt' });
  assert.deepEqual(failed, ['no_answer'], 'a turn that did start and ended without an answer still reports it');
  session.handleExit(0, null);
});

test('restarting a never-used session starts fresh; any sign of use keeps the resume refusal', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-fresh-restart-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  try {
    for (const [use, starts] of [[{}, 1], [{ lastUserAt: 5 }, 0], [{ userActiveAt: 5 }, 0], [{ freshConversation: false }, 0]]) {
      const started = [], errors = [];
      const session = { id: 'codex-1', provider: getProvider('codex'), name: 'Codex', cwd: dataDir, cols: 80, rows: 24,
        freshConversation: true, lastUserAt: 0, lastAgentAt: 0, userActiveAt: 0, stopForRestart: async () => {}, ...use };
      server.sessions.set(session.id, session);
      server.persistence.register(session);
      server.startSession = (options) => { started.push(options); return { cols: 80, rows: 24 }; };
      server.broadcastSessionError = (id, error) => errors.push(error.code);
      await server.restartSession({ sessionId: session.id }, { modelOverride: 'gpt-x' });
      assert.equal(started.length, starts, JSON.stringify(use));
      assert.deepEqual(errors, starts ? [] : ['missing_resume_handle']);
      if (starts) assert.equal(started[0].providerOptions.resumeHandle, undefined);
      server.sessions.delete(session.id);
      server.persistence.remove(session.id);
    }
  } finally { server.sessions.clear(); await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
