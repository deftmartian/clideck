'use strict';
// Fork: the one request guard for the engine's local HTTP routes (server.js, http-routes.js, changes.js,
// content-edit.js, clipboard-image-http.js). A request passes when
//   - the peer is loopback,
//   - any Origin it carries is the engine's own (or an explicitly allowed proxy origin), and
//   - Sec-Fetch-Site is absent (CLI, curl), `same-origin` or `none` (typed URL). `same-site` is refused: another
//     port on the same machine is not this page.
// The Host check is not repeated here: handleHttp applies it to every route first.
// `site: false` skips only the Sec-Fetch-Site rule, for /content, whose sandboxed previews load sub-resources from an
// opaque origin that browsers label cross-site.
const { timingSafeEqual } = require('crypto');
const { isAllowedWebSocketOrigin, isLoopbackAddress, isLoopbackHost } = require('../security');

// No page on another origin may frame the app (clickjacking of menus, allow prompts and deletes). Both headers: the CSP
// one is the standard, X-Frame-Options covers older browsers. Responses that send their own Content-Security-Policy
// (/content, offline mode) repeat FRAME_ANCESTORS in it, because a header written with writeHead replaces this one.
const FRAME_ANCESTORS = "frame-ancestors 'self'";

function applyFramingHeaders(res) {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', FRAME_ANCESTORS);
}

function fetchSiteAllowed(req) {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

function localPeerAndOrigin(req, bindHost) {
  return isLoopbackAddress(req.socket?.remoteAddress)
    && isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, bindHost);
}

function localRequestAllowed(server, req, { site = true } = {}) {
  return server.allowLocalApi(req) && (!site || fetchSiteAllowed(req));
}

// True when the request may proceed. Otherwise answers 403 `local_only` and drains the body.
function requireLocal(server, req, res, options) {
  if (localRequestAllowed(server, req, options)) return true;
  req.resume?.();
  if (!res.headersSent) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'local_only' }));
  }
  return false;
}

// Per-request gate for HeadlessServer.handleHttp: framing headers on every response, a single Host check for
// every route, and loopback /api/* origin + Sec-Fetch-Site enforcement. Returns false when already answered.
function guardHttpRequest(server, req, res, pathname, sendJson) {
  applyFramingHeaders(res);
  if (!server.allowLocalHost(req)) {
    req.resume?.();
    sendJson(res, 403, { ok: false, error: 'host_forbidden' });
    return false;
  }
  if (pathname.startsWith('/api/') && isLoopbackHost(server.host) && !requireLocal(server, req, res)) return false;
  return true;
}

function tokensMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

// Hooks are local scripts: a loopback peer (no fail-open when missing) and never a browser (which sends Origin).
// Checked before session lookup so a refusal reveals nothing about session ids.
function guardHookPeer(req, res) {
  if (isLoopbackAddress(req.socket?.remoteAddress) && req.headers.origin === undefined) return true;
  req.resume?.();
  res.writeHead(403).end();
  return false;
}

const TOKEN_HOOK_PROVIDERS = new Set(['codex', 'claude-code', 'grok', 'antigravity']);

// Verify provider tag (global hook files like Grok/Antigravity) and per-launch token. Drops mismatches with 204.
function verifyHookCaller(req, res, session) {
  const tagged = req.headers['x-clideck-provider'];
  if (typeof tagged === 'string' && tagged && tagged !== session.provider.id) {
    res.writeHead(204).end();
    return false;
  }
  if (TOKEN_HOOK_PROVIDERS.has(session.provider.id)
    && !tokensMatch(req.headers['x-clideck-launch'], session.hookToken)) {
    res.writeHead(204).end();
    return false;
  }
  return true;
}

module.exports = {
  FRAME_ANCESTORS,
  applyFramingHeaders,
  fetchSiteAllowed,
  guardHookPeer,
  guardHttpRequest,
  localPeerAndOrigin,
  localRequestAllowed,
  requireLocal,
  tokensMatch,
  verifyHookCaller,
};
