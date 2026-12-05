'use strict';
// Fork: route behaviour the keep-list cut made more important (upload directory validation, static traversal, the
// Files download gate). The hostile Origin and Host shapes for every route live in origin-routes.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HeadlessServer } = require('../../src/server');

class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: id, provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle', turnOpen: false,
      closeRequested: false, closed: false, menu: [], latestUpdate: '', prompts: [], hooks: [] });
  }
  handleHook() {}
  close() { this.closed = true; }
  waitForClose() { return Promise.resolve(); }
}

async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-route-gaps-'));
  const cwd = join(dataDir, 'project'); mkdirSync(cwd);
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const live = new FakeSession('live-session', cwd);
  server.persistence.register(live); server.sessions.set(live.id, live);
  // A persisted session with no running process: dormant.
  const dormant = new FakeSession('dormant-session', cwd);
  server.persistence.register(dormant);
  server.broadcast = () => {};
  try {
    const { port } = await server.listen();
    const call = (method, path, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(body);
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: { ...(data && { 'Content-Length': data.length }), ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
    await fn({ call, cwd, dataDir, live, dormant });
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
}

test('upload directory= accepts an absolute folder for a known session and refuses everything else', async () => {
  await withServer(async ({ call, dataDir, live, dormant }) => {
    const target = join(dataDir, 'target'); mkdirSync(target);
    const put = (query) => call('PUT', `/upload?${query}`, { body: 'payload' });
    const q = (extra) => new URLSearchParams({ name: 'a.txt', ...extra }).toString();

    const ok = await put(q({ sessionId: live.id, directory: target }));
    assert.equal(ok.status, 200, ok.text);
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'payload');
    // A dormant session is a valid target: its row exists, so the dock can upload into its folder.
    assert.equal((await put(q({ sessionId: dormant.id, directory: target, name: 'b.txt' }))).status, 200);

    const refused = [
      ['a relative path', q({ sessionId: live.id, directory: 'target', name: 'c.txt' }), 400, 'invalid_directory'],
      ['a NUL byte', q({ sessionId: live.id, directory: target + '\0', name: 'd.txt' }), 400, 'invalid_directory'],
      ['an over-long path', q({ sessionId: live.id, directory: '/' + 'x'.repeat(4100), name: 'e.txt' }), 400, 'invalid_directory'],
      ['an unknown session', q({ sessionId: 'nope', directory: target, name: 'f.txt' }), 404, 'unknown_session'],
      ['no session at all', q({ directory: target, name: 'g.txt' }), 404, 'unknown_session'],
    ];
    for (const [label, query, status, error] of refused) {
      const answer = await put(query);
      assert.equal(answer.status, status, label);
      assert.equal(answer.json?.error, error, label);
    }
    for (const stray of ['c.txt', 'd.txt', 'e.txt', 'f.txt', 'g.txt']) assert.equal(existsSync(join(target, stray)), false, `${stray} was not written`);
  });
});

test('static paths cannot climb out of the served folder, encoded or not', async () => {
  await withServer(async ({ call }) => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    for (const path of ['/..%2f..%2fpackage.json', '/%2e%2e%2fsrc/server.js', '/%2e%2e/%2e%2e/package.json', '/..%5c..%5cpackage.json', '/%00']) {
      const answer = await call('GET', path);
      assert.notEqual(answer.status, 200, path);
      assert.equal(answer.text.includes(manifest.name) && answer.text.includes('"scripts"'), false, `${path} did not serve package.json`);
      assert.equal(answer.text.includes('class HeadlessServer'), false, `${path} did not serve server source`);
    }
  });
});

test('the Files download serves a file of a known session and refuses unknown sessions and relative paths', async () => {
  await withServer(async ({ call, cwd, live }) => {
    writeFileSync(join(cwd, 'out.bin'), 'bytes');
    const url = (extra) => `/api/files/download?${new URLSearchParams(extra)}`;
    const good = await call('GET', url({ sessionId: live.id, path: join(cwd, 'out.bin') }));
    assert.equal(good.status, 200);
    assert.equal(good.text, 'bytes');
    assert.match(good.headers['content-disposition'], /^attachment;/);
    assert.equal(good.headers['x-content-type-options'], 'nosniff');
    assert.equal((await call('GET', url({ sessionId: 'nope', path: join(cwd, 'out.bin') }))).status, 404);
    assert.equal((await call('GET', url({ sessionId: live.id, path: 'out.bin' }))).status, 400);
    assert.equal((await call('GET', url({ sessionId: live.id, path: join(cwd, 'missing') }))).status, 404);
  });
});
