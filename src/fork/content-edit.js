'use strict';
// Fork: edit-and-save for the previews of files the code view shows (public/js/fork-code-view.js).
//
//   GET  /api/content/<id>/source?sessionId=   -> { ok, writable, reason?, text?, revision? }
//   POST /api/content/<id>/save  {sessionId, text, revision} -> { ok, revision }
//
// The file path is never supplied by the client: it comes from the content entry the engine already holds, and
// is re-resolved on every call through ContentStore.servable() (the confinement /content/<id> uses: files an
// agent showed stay inside the session's working directory, files the user opened keep their own rules). Only
// `text` and `markdown` previews backed by a file on disk are editable; stdin payloads are refused. The write itself is the
// Files save (src/files.js saveText): SHA-256 revision conflict check, O_NOFOLLOW, atomic temp-and-rename that
// keeps mode and owner, hard-link refusal, one mutation at a time, UTF-8 up to 1 MiB.
//
// Same request checks as /api/files (loopback peer, same-origin Origin, not Sec-Fetch-Site cross-site,
// loopback Host) plus a known session that owns the content. There is no token yet: see LOCAL-MAINTENANCE.md.
const { MAX_TEXT_BYTES, readText } = require('../files');
const { ContentError } = require('../content-store');

const ROUTE = /^\/api\/content\/([A-Za-z0-9_-]+)\/(source|save)$/;
const STATUS = {
  conflict: 409, hard_link: 409, changed: 409, read_only: 409,
  too_large: 413, not_text: 415, invalid_request: 400,
  outside_scope: 403, ELOOP: 403, EACCES: 403, EPERM: 403, EROFS: 403,
  not_found: 404, ENOENT: 404, unknown_session: 404, invalid_cwd: 409,
};

class EditError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// A plain GET carries no Origin, so a DNS-rebound page would pass the shared origin check; require a
// loopback Host and a same-origin (or navigation-less) fetch for both verbs.
function allowed(server, req) {
  const site = req.headers['sec-fetch-site'];
  if (!server.allowLocalApi(req) || (site && site !== 'same-origin' && site !== 'none')) return false;
  return server.allowLocalHost(req);
}

// The entry's file, or an EditError saying why it cannot be edited.
async function target(server, contentId, sessionId) {
  const entry = typeof sessionId === 'string' ? server.contentStore.get(contentId) : null;
  if (!entry || entry.sessionId !== sessionId) throw new EditError('not_found', 'That preview is not open.');
  if (!server.persistence.get(sessionId)) throw new EditError('unknown_session', 'Unknown session.');
  if (entry.source !== 'file') throw new EditError('read_only', 'Piped or inline previews have no file to save to.');
  // Markdown files are edited in the code view too (the tab's Edit toggle); other kinds have no editor.
  if (entry.kind !== 'text' && entry.kind !== 'markdown') throw new EditError('read_only', 'Only text and Markdown previews can be edited.');
  let served;
  try { served = await server.contentStore.servable(contentId); }
  catch (error) {
    if (error instanceof ContentError) throw new EditError(error.code, error.message);
    throw error;
  }
  // Always the exact file that was shown: a path that now resolves elsewhere (a link swapped in) is refused.
  if (served.path !== entry.path) throw new EditError('changed', 'The file was replaced by a link or moved. Reopen it before saving.');
  return served.path;
}

async function handle(server, req, res, pathname, { sendJson, readJson }) {
  const match = ROUTE.exec(pathname);
  if (!match || (match[2] === 'source') !== (req.method === 'GET') || (match[2] === 'save' && req.method !== 'POST')) return false;
  if (!allowed(server, req)) { sendJson(res, 403, { ok: false, error: 'local_only' }); return true; }
  try {
    if (match[2] === 'source') {
      const sessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId');
      const path = await target(server, match[1], sessionId);
      res.setHeader('Cache-Control', 'no-store');
      try {
        const { text, revision, links } = await readText(path);
        // `links` lets the client refuse a hard-linked file up front: a save would replace the link.
        sendJson(res, 200, { ok: true, writable: true, text, revision, links });
      } catch (error) {
        // Too large or not UTF-8 text: still viewable, just not editable.
        if (error.code !== 'too_large' && error.code !== 'not_text') throw error;
        sendJson(res, 200, { ok: true, writable: false, reason: error.code, message: error.message });
      }
      return true;
    }
    // JSON escapes can take six bytes per text byte.
    const body = await readJson(req, MAX_TEXT_BYTES * 6 + 8192);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EditError('invalid_request', 'Invalid request.');
    const path = await target(server, match[1], body.sessionId);
    sendJson(res, 200, { ok: true, ...await server.files.save(path, body.text, body.revision) });
  } catch (error) {
    const code = error.code || (/too large/i.test(error.message) ? 'too_large' : 'save_failed');
    sendJson(res, STATUS[code] || 400, { ok: false, error: code, message: error.message });
  }
  return true;
}

module.exports = { handle, ROUTE };
