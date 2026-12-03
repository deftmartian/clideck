const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const WebSocket = require('ws');
const { hasValidControlFields } = require('../src/control');
const { isAllowedWebSocketOrigin, isLoopbackAddress, isLoopbackHost } = require('../src/security');
const { HeadlessServer } = require('../src/server');

function openSocket(url, options) {
  const socket = new WebSocket(url, options);
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function closed(socket) {
  return new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

function connectionError(url, origin) {
  const socket = new WebSocket(url, { headers: { Origin: origin } });
  return new Promise((resolve, reject) => {
    socket.once('open', () => {
      socket.close();
      reject(new Error('hostile origin connected'));
    });
    socket.once('error', resolve);
  });
}

test('browser WebSockets require the engine origin while non-browser clients remain allowed', () => {
  assert.equal(isAllowedWebSocketOrigin(undefined, '127.0.0.1:4100', '127.0.0.1'), true);
  assert.equal(
    isAllowedWebSocketOrigin('http://127.0.0.1:4100', '127.0.0.1:4100', '127.0.0.1'),
    true,
  );
  assert.equal(
    isAllowedWebSocketOrigin('https://hostile.example', '127.0.0.1:4100', '127.0.0.1'),
    false,
  );
  assert.equal(
    isAllowedWebSocketOrigin('http://hostile.example:4100', 'hostile.example:4100', '127.0.0.1'),
    false,
  );
  assert.equal(isAllowedWebSocketOrigin('not a URL', '127.0.0.1:4100', '127.0.0.1'), false);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  assert.equal(hasValidControlFields({
    type: 'input',
    sessionId: 'session',
    data: '\0',
  }), true);
  assert.equal(hasValidControlFields({
    type: 'session.restart',
    sessionId: 'session',
    theme: 'light',
    cols: 120,
    rows: 40,
  }), true);
  assert.equal(hasValidControlFields({
    type: 'session.restart',
    sessionId: 'session',
    theme: 'sepia',
  }), false);
  assert.equal(hasValidControlFields({
    type: 'session.mute',
    sessionId: 'session',
    muted: true,
  }), true);
  assert.equal(hasValidControlFields({
    type: 'session.mute',
    sessionId: 'session',
    muted: 'yes',
  }), false);
  assert.equal(hasValidControlFields({
    type: 'prompt.answer',
    promptId: 'prompt-id',
    value: '{"marks":[]}',
  }), true);
  assert.equal(hasValidControlFields({
    type: 'prompt.answer',
    promptId: '',
    value: 'answer',
  }), false);
  assert.equal(hasValidControlFields({
    type: 'session.setProject', sessionId: 'session', projectId: null,
  }), true);
  assert.equal(hasValidControlFields({
    type: 'session.setProject', sessionId: 'session', projectId: 'main',
  }), true);
  assert.equal(hasValidControlFields({ type: 'project.delete', id: 'main' }), true);
  assert.equal(hasValidControlFields({
    type: 'project.open',
    cwd: '/tmp/project',
  }), true);
  assert.equal(hasValidControlFields({
    type: 'dirs.list',
    path: '/tmp/project',
    showHidden: false,
  }), true);
  assert.equal(hasValidControlFields({
    type: 'dirs.mkdir',
    parent: '/tmp/project',
    name: '',
  }), true);
  assert.equal(hasValidControlFields({ type: 'config.get' }), true);
  assert.equal(hasValidControlFields({ type: 'checkAvailability' }), true);
  assert.equal(hasValidControlFields({
    type: 'session.create',
    commandId: 'custom-bash',
  }), true);
  assert.equal(hasValidControlFields({
    type: 'config.update',
    config: { prompts: [], defaultCwd: '/tmp/project', future: true },
  }), true);
  assert.equal(hasValidControlFields({
    type: 'config.update',
    config: { prompts: 'invalid' },
  }), false);
  assert.equal(hasValidControlFields({
    type: 'config.update',
    config: { defaultCwd: 'x'.repeat(4097) },
  }), false);
  assert.equal(hasValidControlFields({
    type: 'config.update',
    config: { future: 'x'.repeat(256 * 1024) },
  }), false);
});

test('hostile browser origins cannot upgrade to WebSocket', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-origin-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const address = await server.listen();

  const error = await connectionError(address.url, 'https://hostile.example');
  assert.match(error.message, /Unexpected server response: 401/);
  const ownOrigin = await openSocket(address.url, { headers: { Origin: address.httpUrl } });
  ownOrigin.close();
});

test('ask rejects hostile browser origins and allows originless CLI requests', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-ask-origin-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  server.persistence.register({
    id: 'known-session',
    name: 'Reviewer',
    provider: { id: 'claude-code' },
    cwd: '/tmp/project',
    cols: 120,
    rows: 40,
  });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const address = await server.listen();

  const hostile = await fetch(`${address.httpUrl}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://hostile.example' },
    body: JSON.stringify({ target: 'missing', text: 'hello' }),
  });
  assert.equal(hostile.status, 403);
  assert.equal((await hostile.json()).error, 'origin_forbidden');

  const cli = await fetch(`${address.httpUrl}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'missing', text: 'hello' }),
  });
  assert.equal(cli.status, 404);
  assert.deepEqual(await cli.json(), {
    ok: false,
    error: 'unknown_target',
    targets: [{
      id: 'known-session',
      name: 'Reviewer',
      provider: 'claude-code',
      projectId: null,
      address: '@project/Reviewer',
      supportsAsk: true,
      live: false,
    }],
  });
});

test('malformed controls close only their client and leave the engine available', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-security-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const address = await server.listen();

  const createClient = await openSocket(address.url);
  const createClosed = closed(createClient);
  createClient.send(JSON.stringify({ type: 'session.create', cwd: {} }));
  assert.deepEqual(await createClosed, { code: 1003, reason: 'invalid control fields' });

  const resizeClient = await openSocket(address.url);
  const resizeClosed = closed(resizeClient);
  resizeClient.send(JSON.stringify({
    type: 'resize',
    sessionId: 'missing-session',
    cols: {},
    rows: -1,
  }));
  assert.deepEqual(await resizeClosed, { code: 1003, reason: 'invalid control fields' });

  const renameClient = await openSocket(address.url);
  const renameClosed = closed(renameClient);
  renameClient.send(JSON.stringify({
    type: 'session.rename',
    sessionId: 'missing-session',
    name: {},
  }));
  assert.deepEqual(await renameClosed, { code: 1003, reason: 'invalid control fields' });

  server.sessions.set('throwing-session', {
    closed: false,
    resize() {
      throw new Error('resize failed');
    },
    close() {
      this.closed = true;
    },
    waitForClose() {
      return Promise.resolve();
    },
  });
  const runtimeClient = await openSocket(address.url);
  const runtimeClosed = closed(runtimeClient);
  runtimeClient.send(JSON.stringify({
    type: 'resize',
    sessionId: 'throwing-session',
    cols: 100,
    rows: 30,
  }));
  assert.deepEqual(await runtimeClosed, { code: 1011, reason: 'control failed' });

  const healthyClient = await openSocket(address.url);
  assert.equal(healthyClient.readyState, WebSocket.OPEN);
  healthyClient.close();
  assert.equal((await fetch(`${address.httpUrl}/`)).status, 200);
});

test('explicit gateway origin must match Host and cannot authorize another origin', () => {
 const gateway='https://clideck.example';
 assert.equal(isAllowedWebSocketOrigin(gateway,'clideck.example','127.0.0.1',gateway),true);
 assert.equal(isAllowedWebSocketOrigin(gateway,'CLIDECK.EXAMPLE:443','127.0.0.1','https://clideck.example/'),true);
 assert.equal(isAllowedWebSocketOrigin('https://other.example','other.example','127.0.0.1',gateway),false);
 assert.equal(isAllowedWebSocketOrigin(gateway,'other.example','127.0.0.1',gateway),false);
 assert.equal(isAllowedWebSocketOrigin('http://localhost:4000','evil@localhost:4000','127.0.0.1'),false);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,cursor:{generation:'g',seq:-1}}),false);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,claimResize:true,strategy:'auto',slot:'side1'}),true);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,claimResize:'yes'}),false);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,strategy:'bogus'}),false);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,slot:'side9'}),true);
 assert.equal(hasValidControlFields({type:'session.subscribe',id:'one',cols:80,rows:24,slot:'x'.repeat(17)}),false);
 assert.equal(hasValidControlFields({type:'session.create',sideOf:'parent-1'}),true);
 assert.equal(hasValidControlFields({type:'session.create',sideOf:''}),false);
 assert.equal(hasValidControlFields({type:'session.resume',sessionId:'s1',touchUi:true}),true);
 assert.equal(hasValidControlFields({type:'session.resume',sessionId:'s1',touchUi:'yes'}),false);
 assert.equal(hasValidControlFields({type:'session.restart',sessionId:'s1',touchUi:false}),true);
 assert.equal(hasValidControlFields({type:'session.restart',sessionId:'s1',touchUi:1}),false);
 assert.equal(hasValidControlFields({type:'input',sessionId:'s1',data:'hi',requestId:'req-1'}),true);
 assert.equal(hasValidControlFields({type:'input',sessionId:'s1',data:'hi',requestId:123}),false);
 assert.equal(hasValidControlFields({type:'session.history.get',sessionId:'s1',requestId:'r1'}),true);
 assert.equal(hasValidControlFields({type:'session.history.get',sessionId:'',requestId:'r1'}),false);
});

test('POST /hooks/:id/:route enforces loopback, grok hookToken, and fork connect omits duplicate transcript.cache', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-hooks-sec-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { httpUrl, url } = await server.listen();
  let hookCalls = 0;
  server.sessions.set('grok-1', {
    id: 'grok-1',
    closed: false,
    provider: { id: 'grok' },
    hookToken: 'secret-token-123',
    handleHook() { hookCalls += 1; },
    close() { this.closed = true; },
    waitForClose() { return Promise.resolve(); },
  });

  // Wrong token returns 204 without calling handleHook; right token delivers hook.
  const wrong = await fetch(`${httpUrl}/hooks/grok-1/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Clideck-Launch': 'wrong-token-123' },
    body: '{}',
  });
  assert.equal(wrong.status, 204);
  assert.equal(hookCalls, 0);

  const right = await fetch(`${httpUrl}/hooks/grok-1/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Clideck-Launch': 'secret-token-123' },
    body: '{}',
  });
  assert.equal(right.status, 204);
  assert.equal(hookCalls, 1);

  // Non-loopback remoteAddress is rejected with 403.
  let statusCode = 0;
  await server.handleHttp({
    method: 'POST',
    url: '/hooks/grok-1/start',
    headers: { 'x-clideck-launch': 'secret-token-123' },
    socket: { remoteAddress: '192.168.1.25' },
  }, {
    writeHead(code) { statusCode = code; return this; },
    end() {},
    setHeader() {},
  });
  assert.equal(statusCode, 403);

  // Fork WebSocket connect sends sessions.inventory and does NOT push transcript.cache eagerly.
  const forkSocket = await openSocket(`${url}/?protocol=fork-v6`, { headers: { Origin: httpUrl } });
  const received = [];
  await new Promise((resolve) => {
    forkSocket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg.type);
      if (msg.type === 'sessions.inventory') resolve();
    });
  });
  forkSocket.close();
  assert.equal(received.includes('transcript.cache'), false);

  // Health route moved into fork http-routes still responds 200 with protocol.
  const health = await fetch(`${httpUrl}/api/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.protocol, 'fork-v6');
});

test('fork input handler preserves errors, provides fallback when rejected, and touches persistence on frames', async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-input-sec-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  context.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await server.listen();
  const touched = [];
  const origTouch = server.persistence.touch.bind(server.persistence);
  server.persistence.touch = (id, fields) => { touched.push(id); return origTouch(id, fields); };
  const sent = [];
  const ws = { readyState: WebSocket.OPEN, send: raw => sent.push(JSON.parse(raw)) };

  let draftResult = true;
  let throwOnInput = false;
  server.sessions.set('s1', {
    id: 's1',
    closed: false,
    inputSubmitTimer: null,
    writeInput() { if (throwOnInput) throw new Error('pty write broken'); return true; },
    writeAttachmentDraft() { return draftResult; },
    markUserActivity() {},
    close() { this.closed = true; },
    waitForClose() { return Promise.resolve(); },
  });

  server.handleControl(ws, JSON.stringify({
    type: 'input', sessionId: 's1', frames: ['\x1b[200~img\x1b[201~'], submit: true, requestId: 'r1',
  }));
  assert.equal(sent.at(-1).ok, true);
  assert.ok(touched.includes('s1'), 'frames input touches persistence');

  draftResult = false;
  server.handleControl(ws, JSON.stringify({
    type: 'input', sessionId: 's1', frames: ['\x1b[200~img\x1b[201~'], submit: true, requestId: 'r2',
  }));
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /not inserted/i);

  throwOnInput = true;
  server.sessions.get('s1').inputSubmitTimer = 1;
  server.handleControl(ws, JSON.stringify({ type: 'input', sessionId: 's1', data: 'abc' }));
  assert.equal(sent.at(-1).type, 'input.rejected');
  assert.match(sent.at(-1).error, /pty write broken/);
});
