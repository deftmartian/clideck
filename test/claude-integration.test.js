const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const http = require('http');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { claudeProvider } = require('../src/claude-provider');
const { renderStatusLine, userStatusLine } = require('../src/claude-statusline');

const payload = {
  model: { display_name: 'Opus' },
  context_window: { context_window_size: 200000, used_percentage: 41.6, current_usage: { input_tokens: 83000 } },
};

test('fresh Claude launches choose their conversation id; explicit selections are left alone', () => {
  const launches = [
    claudeProvider.createLaunch({ port: 1, sessionId: 's' }),
    claudeProvider.createLaunch({ port: 1, sessionId: 's', resumeHandle: 'native' }),
    claudeProvider.createLaunch({ port: 1, sessionId: 's', extraArgs: ['--continue'] }),
    claudeProvider.createLaunch({ port: 1, sessionId: 's', command: 'claude --session-id=x' }),
  ];
  try {
    const [fresh, resumed, continued, explicit] = launches;
    const at = fresh.args.indexOf('--session-id');
    assert.match(fresh.args[at + 1], /^[0-9a-f-]{36}$/);
    assert.equal(fresh.resumeHandle, fresh.args[at + 1]);
    assert.deepEqual(resumed.args.slice(-2), ['--resume', 'native']);
    for (const launch of [resumed, continued, explicit]) {
      assert.equal(launch.args.includes('--session-id'), false);
      assert.equal(launch.resumeHandle, undefined);
    }
  } finally {
    for (const launch of launches) launch.cleanup();
  }
});

test('Claude settings route permission and elicitation notifications to menu detection', () => {
  const launch = claudeProvider.createLaunch({ port: 1, sessionId: 's' });
  try {
    const settings = JSON.parse(readFileSync(launch.args[launch.args.indexOf('--settings') + 1], 'utf8'));
    const routes = Object.fromEntries(settings.hooks.Notification.map(entry => [entry.matcher, entry.hooks[0].command.split(' ')[4]]));
    assert.deepEqual(routes, { idle_prompt: 'idle', permission_prompt: 'menu', elicitation_dialog: 'menu' });
  } finally {
    launch.cleanup();
  }
});

test('the status line runs only user-level statusLine asynchronously and ignores repository settings', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'clideck-statusline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  mkdirSync(profile); mkdirSync(join(project, '.claude'), { recursive: true });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: profile };

  assert.equal(await renderStatusLine(JSON.stringify(payload), env), 'Opus · 42% context');

  // Untrusted repository settings must never execute statusLine commands.
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo repo-line' } }));
  writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo local-line' } }));
  assert.equal(userStatusLine({ cwd: project }, env), null);
  assert.equal(await renderStatusLine(JSON.stringify({ ...payload, cwd: project }), env), 'Opus · 42% context');

  // User-level statusLine runs asynchronously and ignores repository overrides.
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo user-line' } }));
  assert.equal(userStatusLine({ cwd: project }, env).command, 'echo user-line');
  assert.equal((await renderStatusLine(JSON.stringify({ ...payload, cwd: project }), env)).trim(), 'user-line');

  // CliDeck's own hook is never chained to itself.
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'node claude-hook.js 1 s context' } }));
  assert.equal(userStatusLine({ cwd: project }, env), null);

  // Failing user statusLine falls back to the default line.
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'exit 1' } }));
  assert.equal(await renderStatusLine(JSON.stringify({ ...payload, cwd: project }), env), 'Opus · 42% context');
});

test('claude-hook sends accurate Content-Length for empty stdin and renders statusLine concurrently', async (context) => {
  let received = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = { url: req.url, contentLength: req.headers['content-length'], body };
      res.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => server.close());
  const { port } = server.address();
  const root = mkdtempSync(join(tmpdir(), 'clideck-hook-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  const runHook = (args, input, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, '../src/claude-hook.js'), ...args], { env });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
    child.stdin.end(input);
  });

  const emptyRun = await runHook([String(port), 'sess-1', 'stop'], '', {
    ...process.env, CLAUDE_CONFIG_DIR: root, CLIDECK_URL: `http://127.0.0.1:${port}`,
  });
  assert.equal(emptyRun.status, 0);
  assert.deepEqual(received, { url: '/hooks/sess-1/stop', contentLength: '2', body: '{}' });

  writeFileSync(join(root, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo async-status' } }));
  const ctxRun = await runHook([String(port), 'sess-1', 'context'], JSON.stringify(payload), {
    ...process.env, CLAUDE_CONFIG_DIR: root, CLIDECK_URL: `http://127.0.0.1:${port}`,
  });
  assert.equal(ctxRun.status, 0);
  assert.equal(ctxRun.stdout.trim(), 'async-status');
  assert.equal(received.url, '/hooks/sess-1/context');
  assert.equal(Number(received.contentLength), Buffer.byteLength(received.body));
});

test('a Claude session restarted before its first prompt reclaims its id instead of resuming a conversation that was never written (fork)', (t) => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const config = mkdtempSync(join(tmpdir(), 'clideck-claude-resume-'));
  t.after(() => rmSync(config, { recursive: true, force: true }));
  const launch = (options) => {
    const result = claudeProvider.createLaunch({ port: 1, sessionId: 's', resumeHandle: 'abc-123', claudeConfigDir: config, ...options });
    result.cleanup();
    return result.args.slice(-2);
  };
  const transcript = join(config, 'projects', '-work', 'abc-123.jsonl');
  // Claude reports transcript_path from SessionStart on, before the file exists: that is the normal case.
  assert.deepEqual(launch({ resumeTranscriptPath: transcript }), ['--session-id', 'abc-123']);
  assert.deepEqual(launch({ resumeTranscriptPath: transcript, resumeAnswered: true }), ['--resume', 'abc-123']);
  assert.deepEqual(launch({ resumeTranscriptPath: '' }), ['--session-id', 'abc-123']);
  assert.deepEqual(launch({}), ['--resume', 'abc-123']);
  assert.deepEqual(launch({ resumeTranscriptPath: transcript, extraArgs: ['--continue'] }), ['--resume', 'abc-123']);
  mkdirSync(join(config, 'projects', '-work'), { recursive: true });
  writeFileSync(transcript, '{}\n');
  assert.deepEqual(launch({ resumeTranscriptPath: transcript }), ['--resume', 'abc-123']);
  assert.deepEqual(launch({ resumeTranscriptPath: '' }), ['--resume', 'abc-123']);
  // With no path reported the scan follows the session's own profile (a custom command's env), not the engine's.
  assert.deepEqual(launch({ resumeTranscriptPath: '', claudeConfigDir: undefined, commandEnv: { CLAUDE_CONFIG_DIR: config } }), ['--resume', 'abc-123']);
});

test('resumeLaunch tells the provider what a restart before the first prompt looks like', () => {
  const { HeadlessServer } = require('../src/server');
  const { mkdtempSync, rmSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-resume-launch-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  try {
    const base = { id: 'x', provider: 'claude-code', cwd: '/tmp', resumeHandle: 'abc-123', transcriptPath: '/nonexistent/abc-123.jsonl' };
    const unanswered = server.resumeLaunch(claudeProvider, base).providerOptions;
    assert.equal(unanswered.resumeTranscriptPath, '/nonexistent/abc-123.jsonl');
    assert.equal(unanswered.resumeAnswered, false);
    assert.equal(server.resumeLaunch(claudeProvider, { ...base, lastAgentAt: Date.now() }).providerOptions.resumeAnswered, true);
    const launch = claudeProvider.createLaunch({ port: 1, sessionId: 's', resumeHandle: 'abc-123', ...unanswered });
    launch.cleanup();
    assert.deepEqual(launch.args.slice(-2), ['--session-id', 'abc-123']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a status-line timeout stops the shell and its children, and runaway output is cut off (fork)', async (t) => {
  const { mkdtempSync, readFileSync, rmSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const { runStatusCommand } = require('../src/claude-statusline');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-statusline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'child.pid');
  assert.equal(await runStatusCommand(`sleep 30 & echo $! > '${pidFile}'; wait`, { timeoutMs: 400, env: process.env }), null);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(await runStatusCommand('yes | head -c 200000', { timeoutMs: 3000, env: process.env }), null);
  assert.equal((await runStatusCommand('echo fine', { timeoutMs: 3000, env: process.env })).trim(), 'fine');
});
