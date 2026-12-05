// Fork: edit-and-save for file-backed text previews (src/fork/content-edit.js). The path comes from the content
// entry, never the client; the write is the Files save (revision conflict, atomic, mode/owner kept).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const { createHash } = require('crypto');
const {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');

class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: 'Editor', provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '', prompts: [] });
  }
  close() { this.closed = true; this.emit('event', { type: 'session.closed' }); }
  waitForClose() { return Promise.resolve(); }
}
const sha = (text) => createHash('sha256').update(text).digest('hex');

async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-content-edit-'));
  const cwd = join(dataDir, 'project'); mkdirSync(cwd);
  const outside = join(dataDir, 'outside'); mkdirSync(outside);
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const caller = new FakeSession('editor-session', cwd);
  const other = new FakeSession('other-session', cwd);
  for (const session of [caller, other]) { server.persistence.register(session); server.sessions.set(session.id, session); }
  server.broadcast = () => {};
  try {
    const { httpUrl, port } = await server.listen();
    const call = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const request = http.request(httpUrl + path, { method, headers: { ...(data && { 'Content-Type': 'application/json', 'Content-Length': data.length }), ...headers } }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: response.statusCode, json }); });
      });
      request.on('error', reject);
      request.end(data);
    });
    const show = async (body, sessionId = caller.id) => {
      const result = await call('POST', '/show', { body: { sessionId, ...body } });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      return result.json.contentId;
    };
    const source = (id, sessionId = caller.id, headers) => call('GET', `/api/content/${id}/source?sessionId=${sessionId}`, { headers });
    const save = (id, text, revision, sessionId = caller.id, headers) => call('POST', `/api/content/${id}/save`, { headers, body: { sessionId, text, revision } });
    await fn({ server, cwd, outside, port, call, show, source, save });
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
}

test('saves a shown file through the content route, keeping mode and leaving no temp file', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    const path = join(cwd, 'app.py');
    writeFileSync(path, 'print(1)\n');
    chmodSync(path, 0o640);
    const id = await show({ path });
    const read = await source(id);
    assert.equal(read.status, 200);
    assert.deepEqual({ ...read.json, revision: undefined }, { ok: true, writable: true, text: 'print(1)\n', links: 1, revision: undefined });
    assert.equal(read.json.revision, sha('print(1)\n'));
    const before = statSync(path);
    const saved = await save(id, 'print(2)\n', read.json.revision);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.revision, sha('print(2)\n'));
    assert.equal(readFileSync(path, 'utf8'), 'print(2)\n');
    const after = statSync(path);
    assert.equal(after.mode & 0o7777, 0o640, 'mode kept');
    assert.equal(after.uid, before.uid); assert.equal(after.gid, before.gid);
    assert.deepEqual(readdirSync(cwd).filter((name) => name.includes('.tmp')), []);
    // The next save needs the new revision.
    assert.equal((await save(id, 'print(3)\n', read.json.revision)).status, 409);
    assert.equal((await save(id, 'print(3)\n', saved.json.revision)).status, 200);
  });
});

test('a stale revision is a conflict and the file is untouched; concurrent saves are serialised', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    const path = join(cwd, 'a.py');
    writeFileSync(path, 'one\n');
    const id = await show({ path });
    const { json } = await source(id);
    writeFileSync(path, 'changed elsewhere\n');
    const stale = await save(id, 'mine\n', json.revision);
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error, 'conflict');
    assert.equal(readFileSync(path, 'utf8'), 'changed elsewhere\n');
    const fresh = (await source(id)).json;
    const [a, b] = await Promise.all([save(id, 'first\n', fresh.revision), save(id, 'second\n', fresh.revision)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409], 'exactly one of two same-revision saves wins');
  });
});

test('piped (stdin) and non-editable previews are read-only', async () => {
  await withServer(async ({ cwd, call, show, source, save }) => {
    const piped = await show({ payload: 'print(1)\n', kind: 'text', name: 'piped.py' });
    for (const result of [await source(piped), await save(piped, 'x', sha('print(1)\n'))]) {
      assert.equal(result.status, 409);
      assert.equal(result.json.error, 'read_only');
    }
    const pipedMarkdown = await show({ payload: '# hi\n', kind: 'markdown', name: 'piped.md' });
    for (const result of [await source(pipedMarkdown), await save(pipedMarkdown, '# x\n', sha('# hi\n'))]) {
      assert.equal(result.json.error, 'read_only');
    }
    writeFileSync(join(cwd, 'data.csv'), 'a,b\n');
    const csv = await show({ path: join(cwd, 'data.csv') });
    assert.equal((await save(csv, 'c,d\n', sha('a,b\n'))).json.error, 'read_only');
    assert.equal(readFileSync(join(cwd, 'data.csv'), 'utf8'), 'a,b\n');
    assert.equal((await call('POST', '/api/content/not-a-real-id/save', { body: { sessionId: 'editor-session', text: 'x', revision: 'y' } })).status, 404);
  });
});

test('the target is re-resolved: outside the session folder, link swaps and moved files are refused', async () => {
  await withServer(async ({ cwd, outside, show, source, save }) => {
    const target = join(cwd, 'swap.py');
    writeFileSync(target, 'safe\n');
    writeFileSync(join(outside, 'secret.py'), 'secret\n');
    writeFileSync(join(cwd, 'other.py'), 'other\n');
    const id = await show({ path: target });
    const { json } = await source(id);

    // A link to a file outside the session folder: outside_scope, and the target is never written.
    rmSync(target); symlinkSync(join(outside, 'secret.py'), target);
    for (const result of [await source(id), await save(id, 'pwned\n', sha('secret\n'))]) {
      assert.equal(result.status, 403, JSON.stringify(result.json));
      assert.equal(result.json.error, 'outside_scope');
    }
    assert.equal(readFileSync(join(outside, 'secret.py'), 'utf8'), 'secret\n');

    // A link to another file inside the folder is not the file that was shown.
    rmSync(target); symlinkSync(join(cwd, 'other.py'), target);
    const inside = await save(id, 'pwned\n', sha('other\n'));
    assert.equal(inside.status, 409);
    assert.equal(inside.json.error, 'changed');
    assert.equal(readFileSync(join(cwd, 'other.py'), 'utf8'), 'other\n');

    // The file went away.
    rmSync(target);
    assert.equal((await save(id, 'x\n', json.revision)).status, 404);
  });
});

test('user-opened files keep their own rules: outside the folder is allowed when the user opened it', async () => {
  await withServer(async ({ server, outside, source, save }) => {
    const path = join(outside, 'mine.py');
    writeFileSync(path, 'mine\n');
    const event = await server.contentStore.addOpenFile('editor-session', path);
    const { json } = await source(event.contentId);
    assert.equal(json.writable, true);
    assert.equal((await save(event.contentId, 'edited\n', json.revision)).status, 200);
    assert.equal(readFileSync(path, 'utf8'), 'edited\n');
  });
});

test('files over 1 MiB, non-UTF-8 files and oversized saves are refused', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    const path = join(cwd, 'grow.py');
    writeFileSync(path, 'small\n');
    const id = await show({ path });
    const { json } = await source(id);
    assert.equal((await save(id, 'x'.repeat(1024 * 1024 + 1), json.revision)).status, 413);
    assert.equal((await save(id, 'nul\0byte', json.revision)).status, 400);
    assert.equal(readFileSync(path, 'utf8'), 'small\n');
    writeFileSync(path, 'y'.repeat(1024 * 1024 + 1));
    const big = await source(id);
    assert.deepEqual([big.status, big.json.writable, big.json.reason], [200, false, 'too_large']);
    assert.equal((await save(id, 'x', json.revision)).status, 413);
    writeFileSync(path, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const binary = await source(id);
    assert.deepEqual([binary.json.writable, binary.json.reason], [false, 'not_text']);
  });
});

test('a file-backed Markdown preview is editable and reports its link count', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    writeFileSync(join(cwd, 'notes.md'), '# hi\n');
    const id = await show({ path: join(cwd, 'notes.md') });
    const read = (await source(id)).json;
    assert.equal(read.writable, true);
    assert.equal(read.links, 1);
    assert.equal((await save(id, '# x\n', read.revision)).status, 200);
    assert.equal(readFileSync(join(cwd, 'notes.md'), 'utf8'), '# x\n');
    linkSync(join(cwd, 'notes.md'), join(cwd, 'twin.md'));
    assert.equal((await source(id)).json.links, 2);
  });
});

test('hard-linked files are refused so their link relationship is preserved', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    const path = join(cwd, 'linked.py');
    writeFileSync(path, 'a\n');
    linkSync(path, join(cwd, 'twin.py'));
    const id = await show({ path });
    const { json } = await source(id);
    const result = await save(id, 'b\n', json.revision);
    assert.equal(result.status, 409);
    assert.equal(result.json.error, 'hard_link');
    assert.equal(readFileSync(join(cwd, 'twin.py'), 'utf8'), 'a\n');
  });
});

test('requests must be same-origin, loopback-hosted and name the owning session', async () => {
  await withServer(async ({ cwd, show, source, save }) => {
    const path = join(cwd, 'guard.py');
    writeFileSync(path, 'guard\n');
    const id = await show({ path });
    const { json } = await source(id);
    const refused = [
      { Origin: 'http://evil.example' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' },
      { Host: 'evil.example' },
    ];
    for (const headers of refused) {
      for (const result of [await source(id, 'editor-session', headers), await save(id, 'pwned\n', json.revision, 'editor-session', headers)]) {
        assert.equal(result.status, 403, JSON.stringify(headers));
        // A foreign Host is refused by the server-wide gate before the route's own check.
        assert.equal(result.json.error, headers.Host ? 'host_forbidden' : 'local_only');
      }
    }
    assert.equal(readFileSync(path, 'utf8'), 'guard\n');
    // Another session, an unknown session and a missing id cannot reach this content.
    assert.equal((await save(id, 'x', json.revision, 'other-session')).status, 404);
    assert.equal((await save(id, 'x', json.revision, 'no-such-session')).status, 404);
    assert.equal((await source(id, '')).status, 404);
    assert.equal(readFileSync(path, 'utf8'), 'guard\n');
    // A same-origin request is fine.
    assert.equal((await save(id, 'ok\n', json.revision, 'editor-session', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  });
});

test('the Files editor still saves through the shared save', async () => {
  await withServer(async ({ cwd, call }) => {
    const path = join(cwd, 'plain.txt');
    writeFileSync(path, 'old\n');
    const read = await call('POST', '/api/files', { body: { sessionId: 'editor-session', action: 'read', path } });
    const saved = await call('POST', '/api/files', { body: { sessionId: 'editor-session', action: 'save', path, text: 'new\n', revision: read.json.revision } });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(readFileSync(path, 'utf8'), 'new\n');
    const stale = await call('POST', '/api/files', { body: { sessionId: 'editor-session', action: 'save', path, text: 'newer\n', revision: read.json.revision } });
    assert.equal(stale.json.error, 'conflict');
  });
});

test('content.open accepts a boolean split for a path open and nothing else', () => {
  const { hasValidControlFields } = require('../../src/control');
  const open = (extra) => hasValidControlFields({ type: 'content.open', sessionId: 's', path: '/a/b.md', ...extra });
  assert.equal(open({}), true);
  assert.equal(open({ split: true }), true);
  assert.equal(open({ split: 'yes' }), false);
  assert.equal(hasValidControlFields({ type: 'content.open', sessionId: 's', name: 'n.md', kind: 'markdown', data: '#', split: true }), false);
});

test('a listing names the target of a symlink, which is what the engine keys a document by', async () => {
  const { Files } = require('../../src/files');
  const dir = mkdtempSync(join(tmpdir(), 'clideck-links-'));
  try {
    writeFileSync(join(dir, 'real.md'), '# x\n');
    symlinkSync(join(dir, 'real.md'), join(dir, 'alias.md'));
    const listing = await new Files().request({ action: 'list', path: dir });
    const alias = listing.entries.find((entry) => entry.name === 'alias.md');
    assert.equal(alias.symlink, true);
    assert.equal(alias.target, 'real.md');
    assert.equal(listing.entries.find((entry) => entry.name === 'real.md').target, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
