const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentSession } = require('../../src/session');
const { getProvider } = require('../../src/providers');
const { pasteSafe } = require('../../src/fork/prompt-text');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function liveSession(options = {}) {
  const writes = [];
  const session = new AgentSession({ provider: getProvider('claude-code'), port: 4100, ...options });
  session.terminal = { pid: 1, write: (data) => writes.push(data), kill() {}, resize() {} };
  return { session, writes };
}

test('screen analysis is throttled while output keeps its own cadence', async () => {
  const { session } = liveSession();
  let analyses = 0;
  let outputs = 0;
  const analyze = session.analyzeScreen.bind(session);
  session.analyzeScreen = () => { analyses += 1; analyze(); };
  session.on('event', (event) => { if (event.type === 'output') outputs += 1; });
  for (let i = 0; i < 40; i += 1) {
    session.handleOutput(`line ${i}\r\n`);
    await sleep(15);
  }
  await sleep(250);   // the trailing run must still analyse the last chunk
  session.handleExit(0, null);
  assert.ok(outputs >= 20, `output stays near 16 ms (${outputs} frames)`);
  assert.ok(analyses <= 10, `analysis runs at most every 100 ms (${analyses} runs)`);
  assert.ok(analyses >= 2);
  assert.match(session.screen.lines().join('\n'), /line 39/);
});

test('an explicit flushScreen still analyses at once', () => {
  const { session } = liveSession();
  session.handleOutput('hello\r\n');
  session.flushScreen();
  assert.match(session.screen.lines().join('\n'), /hello/);
  session.handleExit(0, null);
});

test('a prompt cannot end its own bracketed paste', () => {
  const { session, writes } = liveSession({ promptSubmitDelay: () => 5, submitRetryMs: 5 });
  session.sendPrompt('hello\x1b[201~\x1b[Zinjected\x9b31m\x00');
  assert.equal(writes[0], '\x1b[200~hello[201~[Zinjected31m\x1b[201~');
  const inner = writes[0].slice('\x1b[200~'.length, -'\x1b[201~'.length);
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(inner), false);
  assert.equal(writes[0].split('\x1b').length, 3, 'only the paste start and end carry ESC');
  session.handleExit(0, null);
});

test('pasteSafe keeps newlines and tabs and normalises carriage returns', () => {
  assert.equal(pasteSafe('a\r\nb\rc\td\n'), 'a\nb\nc\td\n');
  assert.equal(pasteSafe(null), '');
});

test('userPrompts keeps only the most recent prompts', () => {
  const { session } = liveSession({ promptSubmitDelay: () => 1, submitRetryMs: 1 });
  for (let i = 0; i < 100; i += 1) session.submitPrompt(`prompt ${i}`, false);
  assert.equal(session.userPrompts.length, 64);
  assert.equal(session.userPrompts.at(-1), 'prompt 99');
  assert.equal(session.userPrompts[0], 'prompt 36');
  session.handleExit(0, null);
});

const { createCustomCommandProvider } = require('../../src/custom-command');

test('a resume handle cannot become extra launch arguments', () => {
  const provider = createCustomCommandProvider({
    id: 'c', command: 'agent', canResume: true, env: {},
    resumeCommand: 'agent --resume "{{sessionId}}" --tail',
    sessionIdPattern: 'session: (.+)',
  });
  // A restored backup can carry any string as the handle: it is refused, and a plain one stays one argument.
  assert.throws(() => provider.createLaunch({ resumeHandle: 'abc --config /tmp/evil' }), /plain token/);
  assert.deepEqual(provider.createLaunch({ resumeHandle: 'abc.def' }).args, ['--resume', 'abc.def', '--tail']);
  // Terminal output only yields plain tokens.
  assert.equal(provider.captureResumeHandle('session: abc --config /tmp/evil'), '');
  assert.equal(provider.captureResumeHandle('session: abc-123.x'), 'abc-123.x');
});

test('a custom command that never prints a handle stops being scanned', () => {
  const provider = createCustomCommandProvider({
    id: 'c', command: 'agent', canResume: true, env: {}, resumeCommand: 'agent {{sessionId}}',
    sessionIdPattern: 'never-([a-z]+)',
  });
  let scans = 0;
  const capture = provider.captureResumeHandle;
  provider.captureResumeHandle = (output) => { scans += 1; return capture(output); };
  const session = new AgentSession({ provider, port: 4100 });
  session.terminal = { pid: 1, write() {}, kill() {} };
  const chunk = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 100; i += 1) session.handleOutput(chunk);
  assert.equal(scans, 16, 'scanning stops after 1 MiB of output');
  session.handleExit(0, null);
});
