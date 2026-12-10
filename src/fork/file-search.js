'use strict';
// Fork: name search for the Files dock. GET /api/files/search?sessionId=&root=&q=&hidden=&all=&limit=
// (dispatched from src/fork/http-routes.js; not in src/files.js, which is upstream's).
//
// The server holds a name index per (root, hidden, all), built in the background by the shared bounded walker
// (src/fork/tree-walk.js) and kept in memory for a short time. A request waits a moment for an index that is still
// building and then answers from what has been indexed so far with `complete: false`; the client asks again.
//
// Names only: results are paths, never file contents. Symlinks are listed as links and never descended, unlike
// the tree (which follows a link to a folder when you open it). `.git` is always skipped; a fixed list of
// dependency and cache folders is skipped unless `all=1`; dot-files unless `hidden=1`.
// Like `list`, `root` is not confined to the session folder (the session only has to exist).
const fsp = require('fs/promises');
const { basename, join } = require('path');
const { pathValue } = require('../files');
const { requireLocal } = require('./request-guard');
const { walk } = require('./tree-walk');

const SKIP_NAMES = Object.freeze(['node_modules', '.terraform', '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache',
  '.pytest_cache', '.ruff_cache', '.cache', '.gradle', '.next']);
const SKIP = new Set(SKIP_NAMES);
const DEFAULTS = Object.freeze({
  maxEntries: 150000, maxPathBytes: 16 * 1024 * 1024, maxDepth: 24, walkMs: 20000,
  maxBuilding: 2, keep: 3, ttlMs: 30000, waitMs: 1200, linkTimeoutMs: 250, now: Date.now, walk,
});
const DEFAULT_LIMIT = 100, MAX_LIMIT = 200, MAX_QUERY = 200;
const TIER = Object.freeze({ exact: 0, prefix: 1, word: 2, substring: 3, path: 4, subsequence: 5 });

function fail(message, code = 'invalid_request', status = 400) { throw Object.assign(new Error(message), { code, status }); }

// ── matching ───────────────────────────────────────────────────────────────────────────────────────
const WORD_CHAR = /[\p{L}\p{N}]/u;
const isWordChar = (ch) => WORD_CHAR.test(ch);
// Smart case: a term with an upper-case letter is matched exactly, any other term ignores case.
// A term repeated is one term: it cannot narrow the answer, only multiply the scan.
function parseQuery(q) {
  const terms = [], seen = new Set();
  for (const raw of q.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    terms.push({ text: raw, sensitive: raw !== raw.toLowerCase(), path: raw.includes('/') });
  }
  return terms;
}
function subsequence(name, term) {
  let at = 0;
  for (let i = 0; i < name.length && at < term.length; i++) if (name[i] === term[at]) at++;
  return at === term.length;
}
// Does an occurrence of `term` in `name` start a word (after a non-letter, or at a lower-to-upper hump)?
function atWordStart(name, original, term) {
  for (let from = 0, i; (i = name.indexOf(term, from)) !== -1; from = i + 1) {
    if (i === 0 || !isWordChar(name[i - 1])) return true;
    const a = original[i - 1], b = original[i];
    if (original.length === name.length && a && b && a !== a.toUpperCase() && b !== b.toLowerCase()) return true;
    if (from > 4000) break;
  }
  return false;
}
// The tier a term reaches in one entry, or -1 for no match. `rel` and `low` are the path and its lower-case form.
function termTier(term, rel, low) {
  const hay = term.sensitive ? rel : low;
  const t = term.text;
  if (term.path) {
    const i = hay.indexOf(t);
    if (i === -1) return -1;
    return i === 0 || hay[i - 1] === '/' ? TIER.word : TIER.path;
  }
  const at = hay.lastIndexOf('/') + 1, name = hay.slice(at);
  if (name === t) return TIER.exact;
  if (name.startsWith(t)) return TIER.prefix;
  if (name.includes(t)) return atWordStart(name, rel.slice(rel.lastIndexOf('/') + 1), t) ? TIER.word : TIER.substring;
  if (hay.includes(t)) return TIER.path;
  return subsequence(name, t) ? TIER.subsequence : -1;
}
// A sortable number: tier of the weakest term, then the sum of tiers, then depth, then path length.
function rankKey(tiers, entry) {
  let worst = 0, sum = 0;
  for (const tier of tiers) { if (tier > worst) worst = tier; sum += tier; }
  return ((worst * 64 + Math.min(sum, 63)) * 64 + Math.min(entry.d, 63)) * 4096 + Math.min(entry.rel.length, 4095);
}
function search(entries, terms, limit) {
  const hits = [];
  const tiers = new Array(terms.length);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    let matched = true;
    for (let t = 0; t < terms.length; t++) {
      const tier = termTier(terms[t], entry.rel, entry.low);
      if (tier < 0) { matched = false; break; }
      tiers[t] = tier;
    }
    if (matched) hits.push({ key: rankKey(tiers, entry), i });
  }
  hits.sort((a, b) => a.key - b.key || a.i - b.i);
  return { total: hits.length, page: hits.slice(0, limit).map((hit) => entries[hit.i]) };
}

// ── the index ──────────────────────────────────────────────────────────────────────────────────────
class FileSearch {
  constructor(options = {}) {
    this.o = { ...DEFAULTS, ...options };
    this.indexes = new Map();   // key -> index; insertion order is least recently used first
  }

  expire() {
    const now = this.o.now();
    for (const [key, index] of this.indexes) if (!index.building && now - index.finished > this.o.ttlMs) this.indexes.delete(key);
    const done = [...this.indexes].filter(([, index]) => !index.building);
    for (const [key] of done.slice(0, Math.max(0, done.length - this.o.keep))) this.indexes.delete(key);
  }
  building() { let n = 0; for (const index of this.indexes.values()) if (index.building) n++; return n; }

  // The index for (root, hidden, all): an existing one, or a new background build. Null when the build cap is reached.
  open(root, hidden, all) {
    this.expire();
    const key = `${hidden ? 1 : 0}${all ? 1 : 0}${root}`;
    let index = this.indexes.get(key);
    if (index) { this.indexes.delete(key); this.indexes.set(key, index); return index; }
    if (this.building() >= this.o.maxBuilding) return null;
    index = { root, entries: [], building: true, truncated: false, skipped: [], finished: 0, done: null };
    index.done = this.build(index, hidden, all).then(() => {}, () => { index.truncated = true; }).then(() => {
      index.building = false; index.finished = this.o.now();
      this.expire();
    });
    this.indexes.set(key, index);
    return index;
  }

  async build(index, hidden, all) {
    const { maxEntries, maxPathBytes, maxDepth, walkMs, now } = this.o;
    const skipName = (name) => name === '.git' || (!hidden && name.startsWith('.')) || (!all && SKIP.has(name));
    let bytes = 0;
    const result = await this.o.walk(index.root, {
      maxDepth, budgetMs: walkMs, now, skipDir: skipName,
      visit: (dir, dirents) => {
        const prefix = dir.rel ? `${dir.rel}/` : '';
        for (const dirent of dirents) {
          if (skipName(dirent.name)) continue;
          const kind = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : dirent.isSymbolicLink() ? 'link' : null;
          if (!kind) continue;
          const rel = prefix + dirent.name;
          if (index.entries.length >= maxEntries || bytes + rel.length > maxPathBytes) { index.truncated = true; return 'stop'; }
          bytes += rel.length;
          const low = rel.toLowerCase();
          index.entries.push({ rel, low: low === rel ? rel : low, kind, d: dir.depth });
        }
      },
    });
    if (!result.complete) index.truncated = true;
    index.skipped = all ? [] : SKIP_NAMES.filter((name) => result.skipped.has(name) && (hidden || !name.startsWith('.')));
  }

  async answer({ root, q, hidden, all, limit }) {
    const index = this.open(root, hidden, all);
    if (!index) return null;
    if (index.building) {
      let timer;
      await Promise.race([index.done, new Promise((resolve) => { timer = setTimeout(resolve, this.o.waitMs); timer.unref?.(); })]);
      clearTimeout(timer);
    }
    const terms = parseQuery(q);
    // One snapshot of the index, taken with the search: the build may finish while link targets are resolved
    // below, and an answer must never call partial results complete.
    const complete = !index.building, indexed = index.entries.length, truncated = index.truncated, skipped = index.skipped;
    const { total, page } = terms.length ? search(index.entries, terms, limit) : { total: 0, page: [] };
    const results = [];
    // One budget for every link on the page, not one each: a page of links into a dead mount costs linkTimeoutMs
    // once. Once it is spent, the remaining links are listed under their own names without being asked.
    // (Real time, like the timer that enforces it; `now` is the index clock and may be a test's.)
    const linkDeadline = Date.now() + this.o.linkTimeoutMs;
    for (const entry of page) {
      const path = join(root, entry.rel), item = { path, rel: entry.rel, name: basename(entry.rel), kind: entry.kind };
      // A link's target name: the engine keys an opened document by it (public/js/fork-doc-tabs.js), as `list` reports.
      if (entry.kind === 'link') item.target = basename(await this.linkTarget(path, linkDeadline - Date.now()));
      results.push(item);
    }
    return { ok: true, root, results, total, more: total > results.length, indexed, complete, truncated, skipped };
  }

  // realpath() of a link, or the link itself when that fails or does not answer within `ms` (a target on a dead
  // mount). With no time left the link is not asked at all.
  linkTarget(path, ms) {
    if (!(ms > 0)) return Promise.resolve(path);
    let timer;
    const late = fsp.realpath(path).catch(() => path);
    const giveUp = new Promise((resolve) => { timer = setTimeout(() => resolve(path), ms); timer.unref?.(); });
    return Promise.race([late, giveUp]).finally(() => clearTimeout(timer));
  }
}

// ── HTTP ───────────────────────────────────────────────────────────────────────────────────────────
function flag(value, name) {
  if (value === null || value === '' || value === '0') return false;
  if (value === '1') return true;
  return fail(`${name} must be 0 or 1.`);
}
function limitValue(value) {
  if (value === null || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > MAX_LIMIT) fail(`limit must be 1 to ${MAX_LIMIT}.`);
  return n;
}
async function rootDirectory(value) {
  const path = pathValue(value);
  let real;
  try { real = await fsp.realpath(path); }
  catch (error) { fail(error.message, error.code === 'ENOENT' ? 'ENOENT' : (error.code || 'files_failed'), error.code === 'ENOENT' ? 404 : 400); }
  const info = await fsp.stat(real).catch((error) => fail(error.message, error.code || 'files_failed'));
  if (!info.isDirectory()) fail('Choose a folder to search.', 'not_directory');
  return real;
}

async function handle(server, req, res, { sendJson }) {
  if (!requireLocal(server, req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const query = new URL(req.url, 'http://localhost').searchParams;
    if (!server.persistence.get(query.get('sessionId'))) { sendJson(res, 404, { ok: false, error: 'unknown_session' }); return; }
    const q = query.get('q') ?? '';
    if (q.length > MAX_QUERY || q.includes('\0')) fail('The search text is too long or invalid.');
    const options = { q, hidden: flag(query.get('hidden'), 'hidden'), all: flag(query.get('all'), 'all'), limit: limitValue(query.get('limit')) };
    options.root = await rootDirectory(query.get('root'));
    server.fileSearch ||= new FileSearch();
    const answer = await server.fileSearch.answer(options);
    if (!answer) { sendJson(res, 503, { ok: false, error: 'busy', message: 'Search is busy indexing other folders. Try again in a moment.', retry: true }); return; }
    sendJson(res, 200, answer);
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: error.code || 'files_failed', message: error.message });
  }
}

module.exports = { FileSearch, handle, parseQuery, search, SKIP_NAMES, DEFAULTS };
