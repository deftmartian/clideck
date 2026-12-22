'use strict';
// Fork: the hostile-request table. Every HTTP route the engine serves is listed here, and the list is checked
// against the route literals in the server sources, so a new route fails this file until someone decides what it
// must refuse. Each route then gets four hostile request shapes (foreign Origin, `Origin: null`, another loopback
// port, foreign Host). All are refused with 403 except the routes marked public: the static app shell, which a
// browser loads without a trusted Origin and which carries no session data.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HeadlessServer } = require('../../src/server');

const SOURCES = ['server.js', 'plugin-http.js', 'user-notifications.js', 'monitor-http.js', 'agent-error-http.js', 'project-pulse.js',
  'fork/http-routes.js', 'fork/file-search.js', 'fork/changes.js', 'fork/content-edit.js', 'fork/clipboard-image-http.js'];

// key: what the source scan reports for the route; the table below must account for every key.
// json: send a JSON body. own: the control request carries the engine's own Origin (a browser-only route).
const ROUTES = [
  { key: '/api/health', method: 'GET', path: '/api/health' },
  { key: '/api/ui-version', method: 'GET', path: '/api/ui-version' },
  { key: '/api/tasks', method: 'GET', path: '/api/tasks' },
  { key: '/api/tasks/command', method: 'GET', path: '/api/tasks/command?token=x' },
  { key: '/api/tasks/stop', method: 'POST', path: '/api/tasks/stop', json: { token: 'x', force: false } },
  { key: '/api/pulse', method: 'GET', path: '/api/pulse?projectId=x' },
  { key: '/api/pulse', method: 'POST', path: '/api/pulse', json: {} },
  { key: '/api/provider/models', method: 'GET', path: '/api/provider/models?provider=shell' },
  { key: '/api/monitors', method: 'GET', path: '/api/monitors' },
  { key: '/api/monitors', method: 'POST', path: '/api/monitors', json: {} },
  { key: '/api/session/errors', method: 'POST', path: '/api/session/errors', json: {} },
  { key: '/api/notifications', method: 'GET', path: '/api/notifications' },
  { key: '/api/session/notify', method: 'POST', path: '/api/session/notify', json: {} },
  { key: '/api/plugins', method: 'GET', path: '/api/plugins' },
  { key: '/api/plugins/info', method: 'GET', path: '/api/plugins/info?id=emoji' },
  { key: '/api/plugins/manage', method: 'POST', path: '/api/plugins/manage', json: {} },
  { key: '/api/plugins/install', method: 'POST', path: '/api/plugins/install', json: {} },
  { key: '/api/plugins/command/', method: 'POST', path: '/api/plugins/command/emoji/search', json: {} },
  { key: '/api/session/backup', method: 'POST', path: '/api/session/backup', json: {} },
  { key: '/api/session/restore/preview', method: 'POST', path: '/api/session/restore/preview', json: {} },
  { key: '/api/session/restore', method: 'POST', path: '/api/session/restore', json: {} },
  { key: '/ask', method: 'POST', path: '/ask', json: {} },
  { key: '/api/session/ask', method: 'POST', path: '/api/session/ask', json: {} },
  { key: '/prompt', method: 'POST', path: '/prompt', json: {} },
  { key: '/annotate', method: 'POST', path: '/annotate', json: {} },
  { key: '/show', method: 'POST', path: '/show', json: {} },
  { key: '/upload', method: 'PUT', path: '/upload?name=a.txt' },
  { key: '/content/', method: 'GET', path: '/content/abc123' },
  { key: '/api/session/agents', method: 'GET', path: '/api/session/agents?callerSessionId=x' },
  { key: '/api/config/status', method: 'GET', path: '/api/config/status' },
  { key: '/api/config/recover', method: 'POST', path: '/api/config/recover', json: {} },
  { key: '/api/files/download', method: 'GET', path: '/api/files/download?sessionId=x&path=a' },
  { key: '/api/files/search', method: 'GET', path: '/api/files/search?sessionId=x&root=/&q=a' },
  { key: '/api/files/git', method: 'POST', path: '/api/files/git', json: { sessionId: 'x', dirs: ['/'] } },
  { key: '/api/files', method: 'POST', path: '/api/files', json: {} },
  { key: '/api/changes/', method: 'GET', path: '/api/changes/repos?sessionId=x' },
  { key: '/api/changes/', method: 'GET', path: '/api/changes/info?sessionId=x' },
  { key: '/api/changes/', method: 'GET', path: '/api/changes/summary?sessionId=x' },
  { key: '/api/changes/', method: 'GET', path: '/api/changes/file?sessionId=x&path=a' },
  { key: '/api/changes/open', method: 'POST', path: '/api/changes/open', json: {} },
  { key: '/api/content/', method: 'GET', path: '/api/content/abc123/source' },
  { key: '/api/content/', method: 'POST', path: '/api/content/abc123/save', json: {} },
  { key: '/api/session/spawn', method: 'POST', path: '/api/session/spawn', json: {} },
  { key: '/api/session/worker', method: 'POST', path: '/api/session/worker', json: {} },
  { key: '/api/session/:id/clipboard-image', method: 'POST', path: '/api/session/s1/clipboard-image', own: true,
    headers: { 'X-CliDeck-Protocol': '0' } },
  { key: '/hooks/', method: 'POST', path: '/hooks/s1/start', json: {} },
  // Public: the app shell and its static assets (no session data). A foreign Host is still refused.
  { key: 'static', method: 'GET', path: '/', public: true },
  { key: 'static', method: 'GET', path: '/index.html', public: true },
  { key: 'static', method: 'GET', path: '/plugins/emoji/client.js', public: true },
];

// Route keys found in the sources: quoted route literals, and the fixed prefix of each route regex.
function discoveredKeys() {
  const keys = new Set();
  const root = join(__dirname, '..', '..', 'src');
  for (const file of SOURCES) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const m of text.matchAll(/['"`](\/(?:api|hooks|content|prompt|annotate|show|upload|ask)[A-Za-z0-9/_.-]*)['"`]/g)) keys.add(m[1]);
    for (const m of text.matchAll(/(?:ROUTE|ROUTE_RE)\s*=\s*\/\^((?:\\\/[A-Za-z0-9._-]+)+\\\/?)/g)) keys.add(m[1].replace(/\\\//g, '/'));
    for (const m of text.matchAll(/\.match\(\/\^((?:\\\/[A-Za-z0-9._-]+)+\\\/?)/g)) keys.add(m[1].replace(/\\\//g, '/'));
  }
  // Prefixes and guards that are not routes themselves.
  for (const skip of ['/api/', '/content', '/hooks']) keys.delete(skip);
  return keys;
}

// A discovered key counts as listed when a table key equals it or is a path under it (regex routes list their parts).
function listed(key) {
  const table = new Set(ROUTES.map((r) => r.key));
  return table.has(key) || table.has(key.replace(/\/$/, '') + '/') || key === '/api/session/' || key === '/hooks/' || key === '/content/';
}

test('every route literal in the server sources is listed in the hostile-request table', () => {
  const found = [...discoveredKeys()];
  assert.ok(found.length > 25, `the scan found the routes (${found.length})`);
  const unlisted = found.filter((key) => !listed(key));
  assert.deepEqual(unlisted, [], 'a new route must be added to ROUTES with the requests it must refuse');
  const known = new Set([...discoveredKeys(), 'static', '/api/session/:id/clipboard-image', '/api/plugins/command/', '/api/changes/', '/api/content/', '/content/', '/hooks/']);
  const stale = ROUTES.filter((r) => !known.has(r.key) && !known.has(r.key.replace(/\/$/, '')));
  assert.deepEqual(stale.map((r) => r.key), [], 'a table row names a route the sources no longer have');
});

function request(port, route, headers) {
  return new Promise((resolve, reject) => {
    const body = route.json === undefined ? null : Buffer.from(JSON.stringify(route.json));
    const req = http.request({ host: '127.0.0.1', port, path: route.path, method: route.method,
      headers: { ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }), ...route.headers, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('every route refuses a foreign Origin, Origin: null, another loopback port and a foreign Host', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-origin-table-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  try {
    const { port } = await server.listen();
    const own = `http://127.0.0.1:${port}`;
    const shapes = {
      'foreign Origin': { Origin: 'http://evil.example' },
      'Origin: null': { Origin: 'null' },
      'another loopback port': { Origin: `http://127.0.0.1:${port + 1}` },
      'foreign Host': { Host: `evil.example:${port}`, Origin: own },
      'foreign Host, no Origin': { Host: `evil.example:${port}` },
    };
    for (const route of ROUTES) {
      const label = `${route.method} ${route.path}`;
      // Control: the route is reachable by a legitimate caller, so a 403 below is the guard and not a typo.
      const control = await request(port, route, route.own ? { Origin: own } : {});
      assert.notEqual(control.status, 403, `${label}: a plain local request is not refused`);
      for (const [name, headers] of Object.entries(shapes)) {
        const answer = await request(port, route, headers);
        const hostShape = name.startsWith('foreign Host');
        if (route.public && !hostShape) {
          assert.notEqual(answer.status, 403, `${label} is public: ${name} is not refused`);
          continue;
        }
        assert.equal(answer.status, 403, `${label} with ${name} is refused`);
        if (hostShape) assert.equal(answer.json?.error, 'host_forbidden', `${label} with ${name}`);
      }
    }
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

// The fifth shape cannot be sent over loopback, so it drives the handler with a request from a LAN address.
test('every route refuses a peer that is not on loopback, even with a loopback Host and no Origin', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-origin-table-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  try {
    const { port } = await server.listen();
    for (const route of ROUTES) {
      const req = new PassThrough();
      Object.assign(req, { method: route.method, url: route.path, socket: { remoteAddress: '192.0.2.50' },
        headers: { host: `127.0.0.1:${port}`, ...(route.json !== undefined && { 'content-type': 'application/json' }), ...route.headers } });
      req.end(route.json === undefined ? undefined : JSON.stringify(route.json));
      const sent = { status: 0 };
      const res = new PassThrough();
      Object.assign(res, { headersSent: false, destroyed: false,
        setHeader() {}, getHeader() {}, removeHeader() {},
        writeHead(status) { sent.status = status; this.headersSent = true; return this; } });
      res.resume();
      await Promise.race([server.handleHttp(req, res), new Promise((resolve) => setTimeout(resolve, 1500))]);
      if (route.public) continue;   // the app shell holds no session data
      assert.equal(sent.status, 403, `${route.method} ${route.path} from a non-loopback peer`);
    }
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
