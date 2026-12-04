'use strict';
// Fork HTTP routes. server.js calls handle() once from handleHttp and passes its own sendJson/readJson,
// so upstream's server.js carries one fork line instead of these routes.
const { pipeline } = require('stream/promises');
const { ENGINE_BUILD_VERSION } = require('../build-version');
const { MAX_TEXT_BYTES, openDownload, pathValue } = require('../files');
const { PROTOCOL: FORK_PROTOCOL } = require('./transport');

// ASCII fallback plus RFC 5987 name; header values must never carry control characters or quotes.
function attachmentDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// A plain GET carries no Origin, so a DNS-rebound page would pass the shared origin check;
// require a loopback or explicitly allowed Host and a same-origin fetch.
function allowFileDownload(server, req) {
  const site = req.headers['sec-fetch-site'];
  if (!server.allowLocalApi(req) || (site && site !== 'same-origin' && site !== 'none')) return false;
  return server.allowLocalHost(req);
}

async function handleFileDownload(server, req, res, sendJson) {
  if (!allowFileDownload(server, req)) { sendJson(res, 403, { ok: false, error: 'local_only' }); return; }
  const query = new URL(req.url, 'http://localhost').searchParams;
  let download;
  try {
    if (!server.persistence.get(query.get('sessionId'))) { sendJson(res, 404, { ok: false, error: 'unknown_session' }); return; }
    download = await openDownload(pathValue(query.get('path')));
  } catch (error) {
    sendJson(res, error.code === 'ENOENT' ? 404 : 400, { ok: false, error: error.code || 'files_failed', message: error.message });
    return;
  }
  const { handle, size, name } = download;
  let sent = 0;
  try {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': size,
      'Content-Disposition': attachmentDisposition(name),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (size > 0) {
      // Bounded to the size announced, even if the file grows while streaming.
      const source = handle.createReadStream({ start: 0, end: size - 1, autoClose: true });
      source.on('data', chunk => { sent += chunk.length; });
      await pipeline(source, res);
    } else res.end();
    if (sent !== size) res.destroy(); // The file shrank; make the browser see a failed download.
  } catch { res.destroy(); }
  finally { await handle.close().catch(() => {}); }
}

async function handle(server, req, res, pathname, { sendJson, readJson }) {
  if (req.method === 'GET' && pathname === '/api/health') {
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, { ok: true, version: ENGINE_BUILD_VERSION, protocol: FORK_PROTOCOL });
    return true;
  }
  if (req.method === 'POST' && /\/clipboard-image$/.test(pathname)) {
    if (await server.clipboardImages.handle(req, res)) return true;
  }
  if (req.method === 'POST' && /^\/hook\/grok\/(start|stop|idle|stop-failure|stop-cancelled|session-start|session-end|menu)$/.test(pathname)) {
    await require('./grok-provider').handleLegacyHook(server, req, res, pathname.split('/').at(-1), readJson);
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/config/status') {
    if (!server.allowLocalApi(req) || !server.allowLocalHost(req)) { sendJson(res, 403, { ok: false, error: 'local_only' }); return true; }
    const recovery = server.configStore.recoveryStatus();
    sendJson(res, 200, { ok: true, recovery, writable: !recovery });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/config/recover') {
    if (!server.allowLocalApi(req) || !server.allowLocalHost(req)) { sendJson(res, 403, { ok: false, error: 'local_only' }); return true; }
    try {
      await readJson(req, 1024);
      const result = server.configStore.recover();
      if (result.recovered) server.broadcastConfig(result.config);
      sendJson(res, 200, {
        ok: true,
        recovered: result.recovered,
        preserved: result.preserved,
        recovery: server.configStore.recoveryStatus(),
      });
    } catch (error) {
      sendJson(res, 409, { ok: false, error: error.code || 'config_recovery_failed', message: error.message });
    }
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/session/backup') {
    if (!server.allowLocalApi(req) || !server.allowLocalHost(req)) {
      sendJson(res, 403, { error: 'local_only' });
      return true;
    }
    const createdAt = new Date().toISOString();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="clideck-sessions-${createdAt.replace(/[:.]/g, '-')}.json"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify({
      format: 'clideck-session-backup', version: 1, createdAt,
      sessions: server.persistence.list().filter((entry) => !entry.sideOf),   // side shells are scratch terminals
      projects: server.configStore.get().projects || [],
    }, null, 2));
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/files/download') {
    await handleFileDownload(server, req, res, sendJson);
    return true;
  }
  if (pathname.startsWith('/api/changes/') && await require('./changes').handle(server, req, res, pathname, { sendJson, readJson })) return true;
  if (pathname.startsWith('/api/content/') && await require('./content-edit').handle(server, req, res, pathname, { sendJson, readJson })) return true;
  if (req.method === 'POST' && pathname === '/api/files') {
    if (!server.allowLocalApi(req) || !server.allowLocalHost(req)) {
      sendJson(res, 403, { ok: false, error: 'local_only' }); return true;
    }
    try {
      // JSON escapes can take six bytes per text byte.
      const body = await readJson(req, MAX_TEXT_BYTES * 6 + 8192);
      if (!server.persistence.get(body?.sessionId)) {
        sendJson(res, 404, { ok: false, error: 'unknown_session' }); return true;
      }
      sendJson(res, 200, { ok: true, ...await server.files.request(body) });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.code || 'files_failed', message: error.message });
    }
    return true;
  }
  if (req.method === 'POST' && (pathname === '/api/session/spawn' || pathname === '/api/session/worker')) {
    if (!server.allowLocalApi(req) || !server.allowLocalHost(req)) {
      sendJson(res, 403, { ok: false, error: 'local_only' }); return true;
    }
    let body;
    try { body = await readJson(req, 1024 * 1024); } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_request' }); return true;
    }
    const result = await (pathname === '/api/session/spawn' ? server.workers.spawn(body) : server.workers.control(body));
    sendJson(res, result.ok ? 200 : 409, result);
    return true;
  }
  return false;
}

module.exports = { handle, attachmentDisposition };
