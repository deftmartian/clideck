'use strict';
// Fork: HTTP hardening of the engine's local routes (src/fork/request-guard.js and the routes that call it).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');

class FakeSession extends EventEmitter {
  constructor(id, cwd, provider = 'shell') {
    super();
    Object.assign(this, { id, name: id, provider: { id: provider }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '', prompts: [], hooks: [] });
  }
  handleHook(route) { this.hooks.push(route); }
  close() { this.closed = true; this.emit('event', { type: 'session.closed' }); }
  waitForClose() { return Promise.resolve(); }
}

async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-http-hardening-'));
  const cwd = join(dataDir, 'project'); mkdirSync(cwd);
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const session = new FakeSession('guard-session', cwd);
  server.persistence.register(session); server.sessions.set(session.id, session);
  server.broadcast = () => {};
  try {
    const { httpUrl } = await server.listen();
    const call = (method, path, { headers = {}, body, raw } = {}) => new Promise((resolve, reject) => {
      const data = raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body)));
      const request = http.request(httpUrl + path, { method, headers: { ...(data && { 'Content-Type': 'application/json', 'Content-Length': data.length }), ...headers } }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null; try { json = JSON.parse(text); } catch {}
          resolve({ status: response.statusCode, headers: response.headers, text, json });
        });
      });
      request.on('error', reject);
      request.end(data);
    });
    await fn({ server, session, cwd, dataDir, httpUrl, call });
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
}

test('Sec-Fetch-Site: only same-origin, none or absent pass; same-site is refused like cross-site', async () => {
  await withServer(async ({ call, session }) => {
    const routes = [
      ['GET', '/api/config/status'],
      ['GET', '/api/tasks'],
      ['GET', `/api/files/download?sessionId=${session.id}&path=/nonexistent`],
      ['GET', `/api/changes/repos?sessionId=${session.id}`],
      ['GET', `/api/files/search?sessionId=${session.id}&root=/nonexistent&q=a`],
      ['POST', '/api/files/git', { body: { sessionId: session.id, dirs: ['/nonexistent'] } }],
      ['GET', `/api/session/agents?callerSessionId=${session.id}`],
      ['POST', '/api/session/restore/preview', { body: {} }],
      ['POST', '/ask', { body: { target: 'x', text: 'y' } }],
    ];
    for (const [method, path, options] of routes) {
      for (const site of ['same-site', 'cross-site', 'bogus']) {
        const result = await call(method, path, { ...options, headers: { 'Sec-Fetch-Site': site } });
        assert.equal(result.status, 403, `${method} ${path} ${site}`);
        assert.equal(result.json?.error, 'local_only');
      }
      for (const site of [undefined, 'same-origin', 'none']) {
        const result = await call(method, path, { ...options, headers: site ? { 'Sec-Fetch-Site': site } : {} });
        assert.notEqual(result.status, 403, `${method} ${path} ${site}`);
      }
    }
  });
});

// The Changes view's open route takes free paths and revision names, so it is the CLI's alone: the app's own page
// (same origin, which requireLocal admits) is refused too, whichever browser header gives it away.
test('POST /api/changes/open refuses a same-origin browser page; the CLI shape reaches validation', async () => {
  await withServer(async ({ call, session, cwd, httpUrl, server }) => {
    const sent = []; server.broadcast = (event) => sent.push(event);
    const body = { sessionId: session.id, cwd };
    for (const headers of [{ Origin: httpUrl }, { 'Sec-Fetch-Site': 'same-origin' }, { Origin: httpUrl, 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'none' }]) {
      const result = await call('POST', '/api/changes/open', { body, headers });
      assert.equal(result.status, 403, JSON.stringify(headers));
      assert.equal(result.json?.error, 'cli_only', JSON.stringify(headers));
    }
    // A form post (no preflight) is refused before its body is read, even without browser headers.
    const form = await call('POST', '/api/changes/open', { raw: Buffer.from('sessionId=x'), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
    const cli = await call('POST', '/api/changes/open', { body });
    assert.equal(cli.status, 409, 'a plain local JSON request passes the guard (the folder is simply not a repository)');
    assert.equal(cli.json.error, 'not_a_repo');
    assert.deepEqual(sent, [], 'nothing was broadcast');
  });
});

test('every response says no other origin may frame the app', async () => {
  await withServer(async ({ call, server, session }) => {
    const content = server.contentStore.addPayload(session.id, 'hello', 'text', 'a.txt');
    for (const path of ['/', '/api/health', '/css/app.css', '/no-such-file', `/content/${content.contentId}`, '/api/config/status']) {
      const { headers } = await call('GET', path);
      assert.equal(headers['x-frame-options'], 'SAMEORIGIN', path);
      assert.match(headers['content-security-policy'], /(^|; )frame-ancestors 'self'(;|$)/, path);
    }
  });
});

test('an oversized /show is a 413 with its own code, not a generic 400', async () => {
  await withServer(async ({ call, session }) => {
    const big = Buffer.alloc(13 * 1024 * 1024, 0x61);
    const result = await call('POST', '/show', { raw: Buffer.concat([Buffer.from(`{"sessionId":"${session.id}","kind":"text","name":"a","payload":"`), big, Buffer.from('"}')]) });
    assert.equal(result.status, 413);
    assert.equal(result.json.error, 'too_large');
  });
});

test('an oversized content save is a 413 by error code', async () => {
  await withServer(async ({ call, session, cwd }) => {
    const path = join(cwd, 'big.py');
    writeFileSync(path, 'x\n');
    const shown = await call('POST', '/show', { body: { sessionId: session.id, path } });
    assert.equal(shown.status, 200);
    const text = 'a'.repeat(7 * 1024 * 1024);
    const result = await call('POST', `/api/content/${shown.json.contentId}/save`, { body: { sessionId: session.id, text, revision: 'x' } });
    assert.equal(result.status, 413);
    assert.equal(result.json.error, 'too_large');
  });
});

test('hook route: loopback and no Origin are checked first, and a query string still routes', async () => {
  await withServer(async ({ call, server, session }) => {
    const hook = (path, headers = {}) => call('POST', path, { headers, raw: Buffer.from('{}') });
    assert.equal((await hook(`/hooks/${session.id}/idle?source=test`)).status, 204);
    assert.deepEqual(session.hooks, ['idle'], 'matched on the pathname');
    // A browser always sends an Origin; a hook never does. The refusal is the same for an unknown session.
    assert.equal((await hook(`/hooks/${session.id}/idle`, { Origin: 'http://127.0.0.1' })).status, 403);
    assert.equal((await hook('/hooks/unknown/idle', { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await hook('/hooks/unknown/idle')).status, 404);
    assert.deepEqual(session.hooks, ['idle']);
    // No peer address at all must not pass as local.
    for (const socket of [{}, { remoteAddress: undefined }, { remoteAddress: '192.0.2.9' }]) {
      let status = 0;
      let body = 'unset';
      // A loopback Host, so the server-wide Host gate passes and the hook route's own peer check is what answers.
      await server.handleHttp({ method: 'POST', url: `/hooks/${session.id}/idle`, headers: { host: '127.0.0.1:4000' }, socket, resume() {} },
        { writeHead(code) { status = code; return this; }, end(chunk) { body = chunk ?? ''; }, setHeader() {} });
      assert.equal(status, 403, JSON.stringify(socket));
      assert.equal(body, '', 'the hook route refuses with an empty body; the Host gate would send JSON');
    }
    assert.deepEqual(session.hooks, ['idle']);
  });
});

test('plugin payloads that can run script or markup are sandboxed; inert media are not', async () => {
  await withServer(async ({ call, server, session }) => {
    const policy = async (mime, data = 'x') => {
      const content = server.contentStore.addPluginPayload(session.id, data, 'test/kind', 'payload', mime);
      const { headers, status } = await call('GET', `/content/${content.contentId}`);
      assert.equal(status, 200, mime);
      return headers['content-security-policy'];
    };
    for (const mime of ['image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/xml', 'text/javascript', 'text/html', 'text/markdown']) {
      assert.match(await policy(mime, '<svg xmlns="http://www.w3.org/2000/svg"/>'), /(^|; )sandbox allow-scripts(;|$)/, mime);
    }
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'application/pdf', 'text/plain', 'application/json', 'text/csv']) {
      assert.doesNotMatch(await policy(mime), /sandbox/, mime);
    }
  });
});

test('/api/session/spawn answers an invalid request with 400', async () => {
  await withServer(async ({ call }) => {
    const spawn = await call('POST', '/api/session/spawn', { body: {} });
    assert.equal(spawn.status, 400);
    assert.equal(spawn.json.error, 'invalid_request');
    const worker = await call('POST', '/api/session/worker', { body: { action: 'nonsense' } });
    assert.equal(worker.status, 400);
  });
});

test('the legacy GET session backup is gone', async () => {
  await withServer(async ({ call, session }) => {
    const result = await call('GET', '/api/session/backup');
    assert.equal(result.status, 404);
    assert.doesNotMatch(result.text, new RegExp(session.id));
  });
});

test('an input with a requestId but nothing to insert is still acknowledged', async () => {
  await withServer(async ({ server, session }) => {
    const sent = [];
    const ws = { readyState: 1, send: raw => sent.push(JSON.parse(raw)) };
    session.writeInput = () => assert.fail('nothing to write');
    server.handleControl(ws, JSON.stringify({ type: 'input', sessionId: session.id, data: '', requestId: 'empty-1' }));
    assert.deepEqual(sent.at(-1), { type: 'input.accepted', requestId: 'empty-1', ok: true });
  });
});

test('the static plugin route closes its file when the client goes away', async () => {
  const { servePluginStatic } = require('../../src/static');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-static-fd-'));
  const file = join(dir, 'big.bin');
  writeFileSync(file, Buffer.alloc(8 * 1024 * 1024));
  const { readdirSync, readlinkSync } = require('fs');
  const openOnFile = () => readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === file; } catch { return false; } }).length;
  const { Writable } = require('stream');
  let destroyOnFirst;
  const res = new Writable({ highWaterMark: 1, write(chunk, enc, cb) { cb(); destroyOnFirst?.(); } });
  res.writeHead = () => res;
  const manager = { assetPath: () => file };
  const handled = servePluginStatic({ url: '/plugins/test/public/big.bin', headers: {} }, Object.assign(res, { headersSent: false }), manager);
  destroyOnFirst = () => res.destroy();
  assert.equal(await handled, true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(openOnFile(), 0, 'the descriptor is released');
  rmSync(dir, { recursive: true, force: true });
});

test('a saved file is prepared through one open descriptor and never chmodded or chowned by name', async () => {
  const fsp = require('fs/promises');
  const { Files } = require('../../src/files');
  const { chmodSync, readFileSync, statSync, readdirSync } = require('fs');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-save-'));
  const path = join(dir, 'a.txt');
  writeFileSync(path, 'one\n');
  chmodSync(path, 0o640);
  const files = new Files();
  const { revision } = await files.request({ action: 'read', path });
  const byName = [];
  const originals = {};
  for (const name of ['chmod', 'chown', 'writeFile']) {
    originals[name] = fsp[name];
    fsp[name] = (...args) => { byName.push(name); return originals[name](...args); };
  }
  try { await files.save(path, 'two\n', revision); }
  finally { Object.assign(fsp, originals); }
  assert.deepEqual(byName, [], 'only descriptor methods touch the temporary file');
  assert.equal(readFileSync(path, 'utf8'), 'two\n');
  assert.equal(statSync(path).mode & 0o7777, 0o640);
  assert.deepEqual(readdirSync(dir), ['a.txt']);
  rmSync(dir, { recursive: true, force: true });
});

test('a symlinked file says to open its target instead of showing a raw ELOOP', async () => {
  const { Files } = require('../../src/files');
  const { symlinkSync } = require('fs');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-eloop-'));
  writeFileSync(join(dir, 'real.txt'), 'x');
  symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'));
  await assert.rejects(new Files().request({ action: 'read', path: join(dir, 'link.txt') }),
    (error) => error.code === 'ELOOP' && error.message === "Open the link's target to edit it.");
  rmSync(dir, { recursive: true, force: true });
});

test('Files creates new files with the umask, like any other new file', async () => {
  const { Files } = require('../../src/files');
  const { statSync } = require('fs');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-umask-'));
  const before = process.umask(0o022);
  try {
    const { path } = await new Files().request({ action: 'create', path: dir, kind: 'file', name: 'new.txt' });
    assert.equal(statSync(path).mode & 0o777, 0o644);
    process.umask(0o077);
    const { path: private_ } = await new Files().request({ action: 'create', path: dir, kind: 'file', name: 'private.txt' });
    assert.equal(statSync(private_).mode & 0o777, 0o600);
  } finally { process.umask(before); rmSync(dir, { recursive: true, force: true }); }
});

test('an upload that fails mid-stream gets its 413, not a reset socket', async () => {
  const { saveUpload, UploadError } = require('../../src/upload');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-upload-reset-'));
  const server = http.createServer(async (req, res) => {
    try { await saveUpload(req, dir, 'f.bin', 1024); res.writeHead(200).end(); }
    catch (error) {
      req.resume();
      res.writeHead(error instanceof UploadError ? error.status : 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.code, message: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ port: server.address().port, host: '127.0.0.1', method: 'PUT' }, (response) => {
        let text = ''; response.on('data', (c) => { text += c; }); response.on('end', () => resolve({ status: response.statusCode, json: JSON.parse(text) }));
      });
      request.on('error', reject);
      // Chunked, so there is no Content-Length to refuse up front; the limit trips while the body is still coming.
      const chunk = Buffer.alloc(64 * 1024);
      let sent = 0;
      (function write() { while (sent < 64) { sent += 1; if (!request.write(chunk)) { request.once('drain', write); return; } } request.end(); })();
    });
    assert.equal(result.status, 413);
    assert.equal(result.json.error, 'too_large');
    assert.equal(result.json.message, 'Upload exceeds the 1024 bytes limit.');
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an upload that fails mid-stream is drained to the end, not left stalled', async () => {
  const net = require('net');
  const { saveUpload } = require('../../src/upload');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-upload-drain-'));
  const TOTAL = 32 * 1024 * 1024;
  let drained;
  const finished = new Promise((resolve) => { drained = resolve; });
  const server = http.createServer(async (req, res) => {
    let received = 0;
    req.on('data', (chunk) => { received += chunk.length; });
    try { await saveUpload(req, dir, 'big.bin', 64 * 1024); res.writeHead(200).end(); }
    catch (error) {
      req.on('end', () => drained(received));
      req.resume();
      res.writeHead(413).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    socket.write(`PUT /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${TOTAL}\r\n\r\n`);
    let queued = 0;
    const pump = () => { while (queued < TOTAL) { queued += 65536; if (!socket.write(Buffer.alloc(65536))) { socket.once('drain', pump); return; } } };
    pump();
    const outcome = await Promise.race([finished, new Promise((resolve) => setTimeout(() => resolve('stalled'), 10_000))]);
    assert.notEqual(outcome, 'stalled', 'the rest of the body was never read');
  } finally { socket.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('/content skips only the Sec-Fetch-Site rule; Origin is still checked', async () => {
  await withServer(async ({ call, server, session }) => {
    const { contentId } = server.contentStore.addPayload(session.id, 'hello', 'text', 'a.txt');
    // Sandboxed previews load sub-resources from an opaque origin that browsers label cross-site.
    for (const site of ['cross-site', 'same-site', 'same-origin']) {
      assert.equal((await call('GET', `/content/${contentId}`, { headers: { 'Sec-Fetch-Site': site } })).status, 200, site);
    }
    assert.equal((await call('GET', `/content/${contentId}`, { headers: { Origin: 'http://evil.example' } })).status, 403);
  });
});

test('no /api route answers a same-site GET, including the ones that only checked Origin', async () => {
  await withServer(async ({ call }) => {
    for (const path of ['/api/health', '/api/ui-version', '/api/plugins', '/api/session/agents?callerSessionId=x']) {
      assert.equal((await call('GET', path, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403, path);
      assert.notEqual((await call('GET', path, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 403, path);
      assert.equal((await call('GET', path)).status !== 403, true, path);
    }
  });
});
