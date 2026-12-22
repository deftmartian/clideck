'use strict';
// Fork: the Files dock's name search (src/fork/file-search.js): ranking, smart case, terms, the skip list and the
// hidden/all switches, symlinks, caps, partial answers, index reuse and expiry, and the HTTP route's refusals.
const test = require('node:test');
const { walk } = require('../../src/fork/tree-walk');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { FileSearch, parseQuery, search, DEFAULTS } = require('../../src/fork/file-search');
const { HeadlessServer } = require('../../src/server');

function tempTree(t, files = [], dirs = []) {
  const root = mkdtempSync(join(tmpdir(), 'clideck-search-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
  for (const file of files) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), ''); }
  return root;
}
const ask = (searcher, root, q, extra = {}) => searcher.answer({ root, q, hidden: false, all: false, limit: 100, ...extra });
const rels = (answer) => answer.results.map((r) => r.rel);
// Waits for the background build so the answer is complete.
async function settled(searcher, root, q, extra) {
  for (let i = 0; i < 200; i++) { const answer = await ask(searcher, root, q, extra); if (answer.complete) return answer; }
  throw new Error('index never completed');
}

test('ranking tiers: exact, prefix, word start, substring, path, subsequence', () => {
  const entries = ['x/main', 'main.js', 'src/a-main.js', 'src/domain.js', 'main/readme.md', 'src/mxaxixn.js']
    .map((rel) => ({ rel, low: rel.toLowerCase(), kind: 'file', d: rel.split('/').length - 1 }));
  const out = search(entries, parseQuery('main'), 10).page.map((e) => e.rel);
  assert.deepEqual(out, ['x/main', 'main.js', 'src/a-main.js', 'src/domain.js', 'main/readme.md', 'src/mxaxixn.js']);
});

test('ties: shallower first, then shorter; camel humps count as word starts', () => {
  const entries = ['a/b/foo.js', 'foo.jsx', 'a/foo.js', 'a/FooBar.js', 'a/xfoobar.js']
    .map((rel) => ({ rel, low: rel.toLowerCase(), kind: 'file', d: rel.split('/').length - 1 }));
  assert.deepEqual(search(entries, parseQuery('foo'), 10).page.map((e) => e.rel), ['foo.jsx', 'a/foo.js', 'a/FooBar.js', 'a/b/foo.js', 'a/xfoobar.js']);
  assert.deepEqual(search(entries, parseQuery('bar'), 10).page.map((e) => e.rel), ['a/FooBar.js', 'a/xfoobar.js']);
});

test('smart case, whitespace terms that must all match, and slash terms match the path', async (t) => {
  const root = tempTree(t, ['src/Readme.md', 'src/readme.txt', 'docs/guide.md', 'src/lib/guide.md']);
  const s = new FileSearch();
  assert.deepEqual(rels(await settled(s, root, 'readme')).sort(), ['src/Readme.md', 'src/readme.txt']);
  assert.deepEqual(rels(await settled(s, root, 'Readme')), ['src/Readme.md'], 'an upper-case letter makes the term exact');
  assert.deepEqual(rels(await settled(s, root, 'guide md')).sort(), ['docs/guide.md', 'src/lib/guide.md']);
  assert.deepEqual(rels(await settled(s, root, 'guide src')), ['src/lib/guide.md'], 'src matches the path of a hit that matches guide');
  assert.deepEqual(rels(await settled(s, root, 'src/lib')).includes('src/lib/guide.md'), true);
  assert.deepEqual(rels(await settled(s, root, 'docs/ guide')), ['docs/guide.md']);
  assert.deepEqual((await settled(s, root, '   ')).results, []);
  assert.equal((await settled(s, root, 'zzz')).total, 0);
});

test('hidden files and the fixed skip list; .git is always skipped; the answer names what was skipped', async (t) => {
  const root = tempTree(t, ['a.txt', '.hidden', '.git/config', 'node_modules/pkg/a.txt', '.venv/a.txt', 'src/.env', 'src/a.txt', 'target/a.txt']);
  const s = new FileSearch();
  const plain = await settled(s, root, 'a.txt');
  assert.deepEqual(rels(plain).sort(), ['a.txt', 'src/a.txt', 'target/a.txt']);
  assert.deepEqual(plain.skipped, ['node_modules'], 'dot-folders hidden by the toggle are not reported as skipped');
  assert.deepEqual(rels(await settled(s, root, 'env')), []);
  assert.deepEqual(rels(await settled(s, root, 'env', { hidden: true })), ['src/.env']);
  const hidden = await settled(s, root, 'a.txt', { hidden: true });
  assert.deepEqual(hidden.skipped, ['node_modules', '.venv']);
  assert.ok(!rels(hidden).some((r) => r.startsWith('.git/')), '.git is never listed');
  const all = await settled(s, root, 'a.txt', { all: true, hidden: true });
  assert.deepEqual(rels(all).sort(), ['.venv/a.txt', 'a.txt', 'node_modules/pkg/a.txt', 'src/a.txt', 'target/a.txt']);
  assert.deepEqual(all.skipped, []);
});

test('symlinks are listed as links with the target name and never descended; loops end', async (t) => {
  const root = tempTree(t, ['real/inner.txt', 'f.txt']);
  symlinkSync(join(root, 'real'), join(root, 'to-real'));
  symlinkSync(join(root, 'f.txt'), join(root, 'alias.txt'));
  symlinkSync(root, join(root, 'real', 'loop'));
  symlinkSync(join(root, 'gone'), join(root, 'dangling'));
  const s = new FileSearch();
  const answer = await settled(s, root, 'a');
  const byRel = Object.fromEntries(answer.results.map((r) => [r.rel, r]));
  assert.equal(byRel['alias.txt'].kind, 'link');
  assert.equal(byRel['alias.txt'].target, 'f.txt');
  assert.equal(byRel['to-real'].kind, 'link');
  assert.equal(byRel['to-real'].target, 'real');
  assert.ok(!Object.keys(byRel).some((r) => r.startsWith('to-real/') || r.includes('loop/')));
  assert.equal(byRel.dangling.kind, 'link');
  assert.equal(byRel.dangling.target, 'dangling', 'a link that cannot be resolved reports its own name, as list does');
  assert.equal(answer.truncated, false);
});

test('an unreadable folder is skipped and the rest is indexed', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = tempTree(t, ['ok/a.txt', 'locked/b.txt']);
  chmodSync(join(root, 'locked'), 0);
  let answer;
  try { answer = await settled(new FileSearch(), root, 'txt'); } finally { chmodSync(join(root, 'locked'), 0o755); }
  assert.deepEqual(rels(answer), ['ok/a.txt']);
  assert.equal(answer.complete, true);
});

test('caps: entries, path bytes and depth mark the index truncated, and what fits is still searchable', async (t) => {
  const root = tempTree(t, ['a/1.txt', 'a/2.txt', 'a/3.txt', 'a/b/c/d/deep.txt']);
  const entries = await settled(new FileSearch({ maxEntries: 4 }), root, 'txt');
  assert.equal(entries.truncated, true);
  assert.equal(entries.indexed, 4);
  const bytes = await settled(new FileSearch({ maxPathBytes: 12 }), root, 'a');
  assert.equal(bytes.truncated, true);
  assert.ok(bytes.indexed < 8);
  const depth = await settled(new FileSearch({ maxDepth: 2 }), root, 'deep');
  assert.equal(depth.truncated, true);
  assert.equal(depth.total, 0);
  assert.equal((await settled(new FileSearch(), root, 'deep')).truncated, false);
});

test('the walk time budget truncates the index', async (t) => {
  const root = tempTree(t, ['a/1.txt', 'b/2.txt', 'c/3.txt']);
  let clock = 0;
  const answer = await settled(new FileSearch({ walkMs: 2, now: () => clock++ }), root, 'txt');
  assert.equal(answer.truncated, true);
});

test('limit and more: the page is bounded and total counts every match', async (t) => {
  const root = tempTree(t, Array.from({ length: 30 }, (_, i) => `f${i}.txt`));
  const answer = await settled(new FileSearch(), root, 'txt', { limit: 10 });
  assert.equal(answer.results.length, 10);
  assert.equal(answer.total, 30);
  assert.equal(answer.more, true);
  assert.equal((await settled(new FileSearch(), root, 'txt', { limit: 50 })).more, false);
});

test('a request that cannot wait gets a partial answer, then a complete one from the same index', async (t) => {
  const root = tempTree(t, ['a/1.txt']);
  const s = new FileSearch({ waitMs: 0 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; }), build = s.build.bind(s);
  s.build = async (...args) => { await gate; return build(...args); };
  const first = await ask(s, root, 'txt');
  assert.equal(first.complete, false);
  assert.equal(first.indexed, 0);
  release();
  assert.equal(s.indexes.size, 1);
  const done = await settled(s, root, 'txt');
  assert.equal(done.complete, true);
  assert.deepEqual(rels(done), ['a/1.txt']);
  assert.equal(s.indexes.size, 1, 'one index served every request');
});

test('index reuse, expiry and the keep limit', async (t) => {
  const root = tempTree(t, ['a.txt']);
  let clock = 1000;
  const s = new FileSearch({ now: () => clock, ttlMs: 30000, keep: 2 });
  await settled(s, root, 'a');
  writeFileSync(join(root, 'late.txt'), '');
  assert.equal((await ask(s, root, 'late')).total, 0, 'a fresh index is reused: the new file is not there yet');
  clock += 31000;
  assert.equal((await settled(s, root, 'late')).total, 1, 'an expired index is rebuilt');
  await settled(s, root, 'a', { hidden: true });
  await settled(s, root, 'a', { all: true });
  assert.equal(s.indexes.size, 2, 'only the two most recent indexes are kept');
});

test('at most two indexes build at once; a third is busy', async (t) => {
  const roots = [tempTree(t, ['a.txt']), tempTree(t, ['b.txt']), tempTree(t, ['c.txt'])];
  // Builds are held open by a gate, so the third request meets two builds still running however fast the disk is.
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const s = new FileSearch({ waitMs: 0, maxBuilding: 2, walk: async (...args) => { await gate; return walk(...args); } });
  const first = await Promise.all([ask(s, roots[0], 'a'), ask(s, roots[1], 'b')]);
  assert.ok(first.every(Boolean));
  assert.ok(first.every((answer) => answer.complete === false));
  assert.equal(await ask(s, roots[2], 'c'), null);
  release();
  await Promise.all([...s.indexes.values()].map((index) => index.done));
  assert.ok(await ask(s, roots[2], 'c'), 'a slot is free again once a build ends');
});

const entriesOf = (list) => list.map((rel) => ({ rel, low: rel.toLowerCase(), kind: 'file', d: rel.split('/').length - 1 }));
const order = (list, q) => search(entriesOf(list), parseQuery(q), 50).page.map((e) => e.rel);

test('word starts: a delimiter or a lower-to-upper hump, at any occurrence of the term, not only the first', () => {
  // A word-start hit outranks a substring hit even when it is longer.
  assert.deepEqual(order(['ybar.md', 'foo-bar-long.md'], 'bar'), ['foo-bar-long.md', 'ybar.md'], 'after a delimiter');
  assert.deepEqual(order(['ybar.md', 'fooBarLongName.md'], 'bar'), ['fooBarLongName.md', 'ybar.md'], 'at a camel hump');
  assert.deepEqual(order(['ybar.md', 'xbar-bar.md'], 'bar'), ['xbar-bar.md', 'ybar.md'], 'the second occurrence starts a word');
  assert.deepEqual(order(['ybar.md', 'FOOBAR.md'], 'bar'), ['ybar.md', 'FOOBAR.md'], 'upper to upper is no hump: a substring, the shorter first');
  assert.deepEqual(order(['ybar.md', 'xfoobar.md'], 'bar'), ['ybar.md', 'xfoobar.md'], 'two substrings: the shorter first');
});

test('several terms rank by the weakest term first, then by the sum of tiers', () => {
  // foobar: foo prefix (1) + bar substring (3) = 4, weakest 3.  x-foo-bar: word (2) + word (2) = 4, weakest 2.
  assert.deepEqual(order(['foobar', 'x-foo-bar'], 'foo bar'), ['x-foo-bar', 'foobar']);
  // bar-foo-long-name: bar prefix (1) + foo word (2) = 3.  x-foo-bar: 4. Same weakest (2): the smaller sum first, though longer.
  assert.deepEqual(order(['x-foo-bar', 'bar-foo-long-name'], 'foo bar'), ['bar-foo-long-name', 'x-foo-bar']);
});

test('a term with a slash matches the path: at its start or after a slash is a word start, elsewhere a path hit', () => {
  assert.deepEqual(order(['xsrc/lib', 'a/src/lib', 'src/lib'], 'src/lib'), ['src/lib', 'a/src/lib', 'xsrc/lib']);
  assert.deepEqual(order(['other/x'], 'src/lib'), []);
});

test('parseQuery: a repeated term counts once, order kept; case makes a different term', () => {
  assert.deepEqual(parseQuery('a b  a\tb a').map((term) => term.text), ['a', 'b']);
  assert.deepEqual(parseQuery('Readme readme').map((term) => [term.text, term.sensitive]), [['Readme', true], ['readme', false]]);
  assert.deepEqual(parseQuery('src/ x').map((term) => term.path), [true, false]);
  assert.equal(parseQuery('a '.repeat(100)).length, 1);
});

test('caps are exact: the entry and byte caps that fit everything do not truncate, one less does', async (t) => {
  const root = tempTree(t, ['ab', 'cd']);                     // two entries, 2 + 2 path bytes
  const fits = await settled(new FileSearch({ maxEntries: 2, maxPathBytes: 4 }), root, 'b');
  assert.deepEqual([fits.truncated, fits.indexed], [false, 2]);
  const entries = await settled(new FileSearch({ maxEntries: 1 }), root, 'b');
  assert.deepEqual([entries.truncated, entries.indexed], [true, 1]);
  const bytes = await settled(new FileSearch({ maxPathBytes: 3 }), root, 'b');
  assert.deepEqual([bytes.truncated, bytes.indexed], [true, 1]);
});

test('an index lives exactly ttlMs after it finished', async (t) => {
  const root = tempTree(t, ['a.txt']);
  let clock = 5000;
  const s = new FileSearch({ now: () => clock, ttlMs: 1000 });
  await settled(s, root, 'a');
  writeFileSync(join(root, 'late.txt'), '');
  clock += 1000;
  assert.equal((await ask(s, root, 'late')).total, 0, 'at exactly ttlMs the index is still served');
  clock += 1;
  assert.equal((await settled(s, root, 'late')).total, 1, 'one past it, it is rebuilt');
});

test('a link whose target does not answer is listed under its own name, on time', async (t) => {
  const root = tempTree(t, ['f.txt']);
  // Ranked shortest first: the late failure is asked first (and gets the whole budget), the dead one after it.
  symlinkSync(join(root, 'f.txt'), join(root, 'fail-link'));
  symlinkSync(join(root, 'f.txt'), join(root, 'slow-dead-link'));
  const fsp = require('fs').promises;
  const realpath = fsp.realpath;
  const unhandled = [], asked = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  fsp.realpath = (path, ...rest) => {
    asked.push(String(path));
    if (String(path).endsWith('slow-dead-link')) return new Promise(() => {});                     // a dead mount
    if (String(path).endsWith('fail-link')) return new Promise((_, reject) => setTimeout(() => reject(new Error('EIO')), 80));
    return realpath.call(fsp, path, ...rest);
  };
  t.after(() => { fsp.realpath = realpath; process.off('unhandledRejection', onUnhandled); });
  const s = new FileSearch({ linkTimeoutMs: 20 });
  await settled(s, root, 'zzz');                             // build first, so the timing below is only the links
  const answer = await Promise.race([ask(s, root, 'link'), new Promise((resolve) => setTimeout(() => resolve('hung'), 1000).unref())]);
  assert.notEqual(answer, 'hung', 'answered without waiting on the link');
  assert.ok(asked.some((path) => path.endsWith('/fail-link')), 'the late failure was really asked');
  const byRel = Object.fromEntries(answer.results.map((r) => [r.rel, r.target]));
  assert.deepEqual(byRel, { 'slow-dead-link': 'slow-dead-link', 'fail-link': 'fail-link' });
  await new Promise((resolve) => setTimeout(resolve, 150));   // the late failure arrives after the answer
  assert.deepEqual(unhandled, [], 'a late failure is not an unhandled rejection');
  assert.equal(DEFAULTS.linkTimeoutMs, 250);
});

test('link targets share one budget per answer: many dead links cost linkTimeoutMs once, not once each', async (t) => {
  const root = tempTree(t, ['f.txt']);
  for (let i = 0; i < 20; i++) symlinkSync(join(root, 'f.txt'), join(root, `dead${String(i).padStart(2, '0')}-link`));
  const fsp = require('fs').promises;
  const realpath = fsp.realpath;
  fsp.realpath = (path, ...rest) => (String(path).endsWith('-link') ? new Promise(() => {}) : realpath.call(fsp, path, ...rest));
  t.after(() => { fsp.realpath = realpath; });
  const s = new FileSearch({ linkTimeoutMs: 40 });
  await settled(s, root, 'zzz');
  const started = Date.now();
  const answer = await ask(s, root, 'dead');
  const took = Date.now() - started;
  assert.equal(answer.results.length, 20);
  assert.ok(took < 200, `answered in ${took} ms, not 20 × 40 ms`);
  assert.ok(answer.results.every((r) => r.kind === 'link' && r.target === r.name), 'each unresolved link falls back to its own name');
});

test('an answer is one snapshot: a build that ends while link targets resolve does not make partial results complete', async (t) => {
  const root = tempTree(t, ['target.txt']);
  symlinkSync(join(root, 'target.txt'), join(root, 'lnk'));
  const dirent = (name, kind) => ({ name, isDirectory: () => kind === 'd', isFile: () => kind === 'f', isSymbolicLink: () => kind === 'l' });
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const fakeWalk = async (path, options) => {
    await options.visit({ path, rel: '', depth: 0 }, [dirent('lnk', 'l'), dirent('lnk-a.txt', 'f')]);
    await gate;                                               // the rest of the tree comes after the answer's search
    await options.visit({ path: join(path, 'sub'), rel: 'sub', depth: 1 }, [dirent('lnk-b.txt', 'f'), dirent('lnk-c.txt', 'f')]);
    return { complete: true, skipped: new Set() };
  };
  const s = new FileSearch({ waitMs: 0, walk: fakeWalk });
  const fsp = require('fs').promises;
  const realpath = fsp.realpath;
  fsp.realpath = async (path, ...rest) => {
    if (String(path) === join(root, 'lnk')) { release(); await [...s.indexes.values()][0].done; }   // the build ends meanwhile
    return realpath.call(fsp, path, ...rest);
  };
  t.after(() => { fsp.realpath = realpath; });
  const answer = await ask(s, root, 'lnk');
  assert.equal([...s.indexes.values()][0].building, false, 'the build did end while the answer was being made');
  assert.deepEqual(rels(answer).sort(), ['lnk', 'lnk-a.txt']);
  assert.deepEqual([answer.complete, answer.indexed, answer.total], [false, 2, 2], 'counts and completeness are those of the search');
  assert.equal(answer.results.find((r) => r.rel === 'lnk').target, 'target.txt');
  const next = await ask(s, root, 'lnk');
  assert.deepEqual([next.complete, next.indexed, next.total], [true, 4, 4]);
});

// ── HTTP ──────────────────────────────────────────────────────────────────────────────────────────
class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: id, provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '', prompts: [], hooks: [] });
  }
  handleHook() {}
  close() { this.closed = true; this.emit('event', { type: 'session.closed' }); }
  waitForClose() { return Promise.resolve(); }
}
async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-search-http-'));
  const cwd = join(dataDir, 'project'); mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'needle.txt'), ''); writeFileSync(join(cwd, 'file.txt'), '');
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const session = new FakeSession('search-session', cwd);
  server.persistence.register(session); server.sessions.set(session.id, session);
  server.broadcast = () => {};
  try {
    const { httpUrl } = await server.listen();
    const get = (path, headers = {}) => new Promise((resolve, reject) => {
      http.get(httpUrl + path, { headers }, (response) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch {} resolve({ status: response.statusCode, headers: response.headers, json }); });
      }).on('error', reject);
    });
    await fn({ get, cwd, session, server });
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
}
const url = (session, params) => `/api/files/search?${new URLSearchParams({ sessionId: session.id, ...params })}`;

test('route: a search answers with the contract shape, no-store, and the root need not be inside the session folder', async () => {
  await withServer(async ({ get, session, cwd }) => {
    let answer;
    for (let i = 0; i < 50; i++) { answer = await get(url(session, { root: cwd, q: 'needle' })); if (answer.json.complete) break; }
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(answer.json).sort(), ['complete', 'indexed', 'more', 'ok', 'results', 'root', 'skipped', 'total', 'truncated']);
    assert.deepEqual(answer.json.results.map((r) => [r.rel, r.name, r.kind, r.path]), [['src/needle.txt', 'needle.txt', 'file', join(cwd, 'src/needle.txt')]]);
    const outside = await get(url(session, { root: join(cwd, 'src'), q: 'needle' }));
    assert.equal(outside.status, 200);
    assert.equal(outside.json.root, join(cwd, 'src'));
  });
});

test('route: refusals', async () => {
  await withServer(async ({ get, session, cwd }) => {
    const code = async (params, expected, error) => {
      const answer = await get(url(session, params));
      assert.equal(answer.status, expected, JSON.stringify(params));
      if (error) assert.equal(answer.json.error, error);
    };
    assert.equal((await get('/api/files/search?sessionId=nope&root=' + encodeURIComponent(cwd) + '&q=a')).status, 404);
    assert.equal((await get('/api/files/search?root=' + encodeURIComponent(cwd) + '&q=a')).json.error, 'unknown_session');
    await code({ root: 'relative', q: 'a' }, 400, 'invalid_request');
    await code({ q: 'a' }, 400, 'invalid_request');
    await code({ root: cwd + '/missing', q: 'a' }, 404);
    await code({ root: join(cwd, 'file.txt'), q: 'a' }, 400, 'not_directory');
    await code({ root: cwd, q: 'a'.repeat(201) }, 400, 'invalid_request');
    await code({ root: cwd, q: 'a\0b' }, 400, 'invalid_request');
    await code({ root: cwd, q: 'a', limit: '0' }, 400);
    await code({ root: cwd, q: 'a', limit: '201' }, 400);
    await code({ root: cwd, q: 'a', limit: 'x' }, 400);
    await code({ root: cwd, q: 'a', hidden: 'yes' }, 400);
    await code({ root: cwd + '\0', q: 'a' }, 400, 'invalid_request');
    for (const site of ['same-site', 'cross-site']) {
      const refused = await get(url(session, { root: cwd, q: 'a' }), { 'Sec-Fetch-Site': site });
      assert.equal(refused.status, 403);
      assert.equal(refused.json.error, 'local_only');
    }
    assert.equal((await get(url(session, { root: cwd, q: 'a' }), { Origin: 'http://evil.example' })).status, 403);
  });
});

test('route: the limits accept their exact bounds, and the switches accept only 0, 1 or nothing', async () => {
  await withServer(async ({ get, session, cwd }) => {
    const status = async (params) => (await get(url(session, { root: cwd, q: 'needle', ...params }))).status;
    for (const limit of ['1', '200', '']) assert.equal(await status({ limit }), 200, `limit=${limit}`);
    for (const limit of ['0', '201', '1.5', '-1', ' 5']) assert.equal(await status({ limit }), 400, `limit=${limit}`);
    assert.equal(await status({ q: 'a'.repeat(200) }), 200, 'a 200-character query');
    assert.equal(await status({ q: 'a'.repeat(201) }), 400);
    for (const name of ['hidden', 'all']) {
      for (const value of ['0', '1', '']) assert.equal(await status({ [name]: value }), 200, `${name}=${value}`);
      for (const value of ['2', 'true', 'yes']) assert.equal(await status({ [name]: value }), 400, `${name}=${value}`);
    }
    let answer;
    for (let i = 0; i < 50; i++) { answer = await get(url(session, { root: cwd, q: 'txt', limit: '1' })); if (answer.json.complete) break; }
    assert.deepEqual([answer.json.results.length, answer.json.total, answer.json.more], [1, 2, true], 'limit=1 is one result of two');
  });
});

test('route: a full index table answers 503 busy with retry', async () => {
  await withServer(async ({ get, session, cwd, server }) => {
    const { FileSearch: Search } = require('../../src/fork/file-search');
    server.fileSearch = new Search({ maxBuilding: 0 });
    const answer = await get(url(session, { root: cwd, q: 'a' }));
    assert.equal(answer.status, 503);
    assert.deepEqual([answer.json.error, answer.json.retry], ['busy', true]);
  });
});
