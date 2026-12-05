const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomCommandProvider } = require('../../src/custom-command');
const { resolveResume } = require('../../src/resume-diagnostics');
const { getProvider } = require('../../src/providers');
const { parseBackup } = require('../../src/backup');
const { isSafeResumeHandle, isSafeCustomHandle } = require('../../src/fork/resume-handle');

const custom = () => createCustomCommandProvider({
  id: 'c', command: 'agent', canResume: true, env: {}, resumeCommand: 'agent --resume {{sessionId}}',
  sessionIdPattern: 'Session ID: (\\S+)',
});

test('a handle that starts with a dash is never a launch argument', () => {
  const provider = custom();
  // Captured from terminal output.
  assert.equal(provider.captureResumeHandle('Session ID: --dangerously-skip-permissions'), '');
  assert.equal(provider.captureResumeHandle('Session ID: abc-123'), 'abc-123');
  // Handed to the launcher (a restored or hook-supplied handle).
  assert.throws(() => provider.createLaunch({ resumeHandle: '--settings=/tmp/x.json' }), /not a plain token/);
  assert.deepEqual(provider.createLaunch({ resumeHandle: 'abc-123' }).args, ['--resume', 'abc-123']);
  assert.equal(isSafeCustomHandle('-x'), false);
});

test('resume is refused for an unsafe saved handle on every provider', () => {
  for (const id of ['claude-code', 'codex', 'gemini']) {
    const decision = resolveResume(getProvider(id), { id: 's', resumeHandle: '--dangerously-skip-permissions' });
    assert.equal(decision.ok, false, id);
    assert.equal(decision.code, 'unsafe_resume_handle');
    assert.equal(decision.handle, '');
  }
  assert.equal(resolveResume(getProvider('codex'), { id: 's', resumeHandle: '0199-abc' }).ok, true);
  assert.equal(isSafeResumeHandle('/home/u/my project/t.jsonl'), true, 'Pi uses a transcript path');
  assert.equal(isSafeResumeHandle('a\nb'), false);
});

test('a backup carrying an option-like resume handle is rejected', () => {
  const backup = (resumeHandle) => ({ format: 'clideck-backup', version: 1, createdAt: new Date().toISOString(),
    settings: {}, projects: [], sessionThemes: {},
    sessions: [{ id: 'programmer', provider: 'codex', cwd: '/tmp', resumeHandle }] });
  assert.doesNotThrow(() => parseBackup(backup('native-chat')));
  assert.throws(() => parseBackup(backup('--settings=/tmp/x.json')), /Invalid session/);
});
