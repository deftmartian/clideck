const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../src/server');
const { isAllowedLocalHost } = require('../src/security');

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
    ['GET', '/api/session/backup', ''],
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
