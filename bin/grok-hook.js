#!/usr/bin/env node
// Exit 0 always. Grok Stop is on the turn path: exit 2 blocks the turn.

const http = require('http');
const https = require('https');

const port = parseInt(process.argv[2], 10);
const route = String(process.argv[3] || '').replace(/[^a-z-]/g, '');
const clideckId = process.env.CLIDECK_SESSION_ID || '';
const launchToken = process.env.CLIDECK_GROK_LAUNCH || '';
if (!port || !route || !clideckId || !launchToken) process.exit(0);

let endpoint;
try {
  const parsed = new URL(process.env.CLIDECK_URL || `http://localhost:${port}`);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
  endpoint = parsed;
} catch {
  endpoint = new URL(`http://localhost:${port}`);
}
const targetUrl = new URL(`/hook/grok/${route}`, endpoint);

let body = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  body += chunk;
  if (body.length > 1e6) process.exit(0);
});
process.stdin.on('end', () => {
  let hook = {};
  try { hook = body.trim() ? JSON.parse(body) : {}; } catch {}

  // Grok uses camelCase; accept snake_case too for Claude-compat payloads.
  const sessionId = hook.sessionId
    || hook.session_id
    || process.env.GROK_SESSION_ID
    || '';
  const source = hook.source || '';
  const reason = hook.reason || '';
  const hookEventName = hook.hookEventName || hook.hook_event_name || '';

  const payload = JSON.stringify({
    clideck_id: clideckId,
    session_id: sessionId || undefined,
    source,
    reason,
    hook_event_name: hookEventName,
    payload: body.trim() || undefined,
  });

  const req = (targetUrl.protocol === 'https:' ? https : http).request(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Clideck-Launch': launchToken,
      'Content-Length': Buffer.byteLength(payload),
    },
    timeout: 2000,
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end(payload);
});
process.stdin.resume();
