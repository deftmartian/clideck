'use strict';

const { resolve } = require('path');
const { PROTOCOL } = require('./transport');
const { createClipboardImageStore } = require('./clipboard-images');
const { requireLocal } = require('./request-guard');

const ROUTE = /^\/api\/session\/([^/?#]+)\/clipboard-image(?:\?.*)?$/;

function createClipboardImageUploadHandler(options) {
  const sessions = options.sessions;
  const { guard, sendJson } = options;   // server.js passes its requireLocal and sendJson
  const store = options.store;
  const maxConcurrent = options.maxConcurrent ?? 2;
  let active = 0;

  async function handle(req, res) {
    const match = ROUTE.exec(String(req.url || ''));
    if (req.method !== 'POST' || !match) return false;
    let id;
    try { id = decodeURIComponent(match[1]); } catch { id = ''; }
    // A browser upload always carries an Origin; the shared guard then checks it, the peer and Sec-Fetch-Site.
    if (!req.headers.origin) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      req.resume?.();
      return true;
    }
    if (!guard(req, res)) return true;
    if (!id || !sessions.getSessions().has(id)) {
      sendJson(res, 404, { error: 'Session not found.' });
      req.resume?.();
      return true;
    }
    if (String(req.headers['x-clideck-protocol'] || '') !== String(PROTOCOL)) {
      sendJson(res, 409, { error: `CliDeck protocol ${PROTOCOL} is required.` });
      req.resume?.();
      return true;
    }
    if (active >= maxConcurrent) {
      sendJson(res, 429, { error: 'Too many image uploads are already in progress.' });
      req.resume?.();
      return true;
    }
    const rawLength = req.headers['content-length'];
    const contentLength = rawLength === undefined ? null : Number(rawLength);
    if (contentLength !== null && (!Number.isSafeInteger(contentLength) || contentLength < 0)) {
      sendJson(res, 400, { error: 'Invalid Content-Length.' });
      req.resume?.();
      return true;
    }

    active += 1;
    try {
      const result = await store.saveRequest(req, {
        id,
        mime: req.headers['content-type'],
        contentLength,
      });
      if (result.aborted) return true;
      if (!result.success) {
        sendJson(res, result.status || 400, { error: result.error });
        return true;
      }
      sendJson(res, 201, { path: result.path, bytes: result.bytes });
      return true;
    } finally {
      active = Math.max(0, active - 1);
    }
  }

  return { handle, activeUploads: () => active };
}

function attachClipboardImages(server, sendJson) {
  return createClipboardImageUploadHandler({
    sessions: { getSessions: () => server.sessions },
    guard: (req, res) => requireLocal(server, req, res),
    sendJson,
    store: createClipboardImageStore({ directory: resolve(server.persistence.dataDir, 'uploads', 'images') }),
  });
}

module.exports = { attachClipboardImages, createClipboardImageUploadHandler };
