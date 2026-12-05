// Fork: request-level hardening. A malformed upgrade or request line must not take the engine down, and the
// server-wide Host gate must refuse DNS-rebound hosts on every route while loopback and allowed hosts still work.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HeadlessServer } = require('../../src/server');

async function withServer(options, fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-hardening-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0, ...options });
  const crashes = [];
  const onCrash = (error) => crashes.push(error);
  process.on('uncaughtException', onCrash);
  try {
    const { port } = await server.listen();
    await fn({ server, port, crashes });
    assert.deepEqual(crashes.map(String), [], 'no uncaught exception');
  } finally {
    process.off('uncaughtException', onCrash);
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// Sends raw bytes and resolves with whatever the server answers before it closes or goes quiet.
function raw(port, bytes) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    const done = () => { socket.destroy(); resolve(data); };
    const timer = setTimeout(done, 400);
    socket.on('connect', () => socket.write(bytes));
    socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
    socket.on('close', () => { clearTimeout(timer); resolve(data); });
    socket.on('error', (error) => { if (error.code === 'ECONNRESET') { clearTimeout(timer); resolve(data); } else reject(error); });
  });
}

function get(port, path, host) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host } }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: response.statusCode, json, text }); });
    });
    request.on('error', reject);
    request.end();
  });
}

const upgrade = (target, extra = '') => `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
  + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`;

for (const requireProtocol of [true, false]) {
  test(`a websocket upgrade for "GET //" leaves the engine running (requireProtocol=${requireProtocol})`, async () => {
    await withServer({ requireProtocol }, async ({ port }) => {
      for (const target of ['//', '//x', '///', '/?protocol=%']) {
        await raw(port, upgrade(target));
        const health = await get(port, '/', `127.0.0.1:${port}`);
        assert.equal(health.status, 200, `still serving after upgrade ${target}`);
      }
    });
  });
}

test('a raw HTTP "GET //" leaves the engine running', async () => {
  await withServer({}, async ({ port }) => {
    const answer = await raw(port, `GET // HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 \d{3}/, 'the server answers the malformed path');
    assert.equal((await get(port, '/', `127.0.0.1:${port}`)).status, 200);
  });
});

test('a rebound Host is refused on every route; loopback hosts still work', async () => {
  await withServer({}, async ({ port }) => {
    for (const path of ['/api/tasks', '/api/monitors', '/api/notifications', '/']) {
      const rebound = await get(port, path, `evil.example:${port}`);
      assert.equal(rebound.status, 403, `${path} with a foreign Host`);
      assert.equal(rebound.json?.error, 'host_forbidden', path);
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        const local = await get(port, path, host);
        assert.notEqual(local.status, 403, `${path} with Host ${host}`);
        assert.ok(local.status < 500, `${path} with Host ${host} answers (${local.status})`);
        assert.notEqual(local.json?.error, 'host_forbidden', `${path} with Host ${host}`);
      }
    }
  });
});

test('a Host listed in CLIDECK_ALLOWED_ORIGINS passes the gate', async () => {
  const saved = process.env.CLIDECK_ALLOWED_ORIGINS;
  process.env.CLIDECK_ALLOWED_ORIGINS = 'http://allowed.example';
  try {
    await withServer({}, async ({ port }) => {
      for (const path of ['/api/tasks', '/api/monitors', '/api/notifications', '/']) {
        const allowed = await get(port, path, 'allowed.example');
        assert.notEqual(allowed.json?.error, 'host_forbidden', `${path} with an allowed Host`);
        assert.ok(allowed.status < 500, path);
        assert.equal((await get(port, path, `evil.example:${port}`)).json?.error, 'host_forbidden', `${path}: other hosts stay refused`);
      }
    });
  } finally {
    if (saved === undefined) delete process.env.CLIDECK_ALLOWED_ORIGINS; else process.env.CLIDECK_ALLOWED_ORIGINS = saved;
  }
});

// ---- merged from local-host.test.js (the keep-list cut); wrapped in a function so its helpers stay private. ----
(() => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const http = require('http');
  const { mkdtempSync, rmSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const { HeadlessServer } = require('../../src/server');
  const { isAllowedLocalHost } = require('../../src/security');

  function request(port, method, path, host, body = '') {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: host,
          ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  test('session-data GETs and fork APIs refuse a rebound Host name and accept loopback', async (context) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-host-'));
    const server = new HeadlessServer({ port: 0, dataDir });
    context.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
    const { port } = await server.listen();
    for (const [method, path, body] of [
      ['POST', '/api/session/backup', '{}'],
      ['GET', '/api/session/agents?callerSessionId=x', ''],
      ['GET', '/content/abc', ''],
      ['GET', '/api/config/status', ''],
      ['POST', '/api/config/recover', '{}'],
      ['POST', '/api/files', '{}'],
      ['POST', '/api/session/spawn', '{}'],
      ['POST', '/api/session/worker', '{}'],
    ]) {
      assert.equal(await request(port, method, path, `attacker.example:${port}`, body), 403, `${method} ${path}`);
      assert.notEqual(await request(port, method, path, `127.0.0.1:${port}`, body), 403, `${method} ${path}`);
    }
  });

  test('isAllowedLocalHost normalizes allowed origins and rejects malformed Host headers', () => {
    assert.equal(isAllowedLocalHost('127.0.0.1:4000'), true);
    assert.equal(isAllowedLocalHost('[::1]:4000'), true);
    assert.equal(isAllowedLocalHost('LOCALHOST:80'), true);
    assert.equal(isAllowedLocalHost('evil@localhost'), false);
    assert.equal(isAllowedLocalHost('localhost/evil'), false);
    assert.equal(isAllowedLocalHost('localhost?x=1'), false);
    assert.equal(isAllowedLocalHost('localhost#frag'), false);
    assert.equal(isAllowedLocalHost('CLIDECK.EXAMPLE:443', 'https://clideck.example/'), true);
    assert.equal(isAllowedLocalHost('clideck.example', 'HTTPS://CLIDECK.EXAMPLE:443/path'), true);
    assert.equal(isAllowedLocalHost('clideck.example:80', 'http://clideck.example'), true);
    assert.equal(isAllowedLocalHost('clideck.example:8080', 'https://clideck.example'), false);
    assert.equal(isAllowedLocalHost('attacker.example', 'https://clideck.example'), false);
  });
})();
