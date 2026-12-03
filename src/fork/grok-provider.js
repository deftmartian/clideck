const { timingSafeEqual } = require('crypto');
const { homedir } = require('os');
const { join } = require('path');
const { openSync, readSync, fstatSync, closeSync } = require('fs');
const { isAllowedWebSocketOrigin, isLoopbackAddress } = require('../security');
const hooks = require('./grok-hooks');
const { watchGrokContext } = require('./grok-context');
const { AGENT_SESSION_GUIDE } = require('../agent-session-guide');
const menu = require('../menu-screen').createMenuParser({ selectionMarker: /[›❯]/u, turnMarker: /^\s*[›❯•]/u });

function transcriptPath(cwd, id, root = join(homedir(), '.grok')) {
  if (!/^[a-f0-9-]{36}$/i.test(id || '')) return '';
  return join(root, 'sessions', encodeURIComponent(cwd), id, 'chat_history.jsonl');
}

function latestReply(path) {
  if (!path) return '';
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - 1024 * 1024);
    const bytes = Buffer.alloc(size - start);
    const length = readSync(fd, bytes, 0, bytes.length, start);
    const lines = bytes.subarray(0, length).toString('utf8').split('\n');
    if (start) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      let item; try { item = JSON.parse(line); } catch { continue; }
      if (item.type === 'user') return '';
      if (item.type === 'assistant' && !item.tool_calls?.length && typeof item.content === 'string') return item.content.trim();
    }
  } catch {} finally { if (fd !== undefined) closeSync(fd); }
  return '';
}

const hasInputPrompt = lines => lines.slice(-10).some(line => /Enter\s*:\s*send/i.test(line) || /^\s*(?:[│┃║]\s*)?[›❯][\s\u00a0]*(?:[│┃║])?\s*$/u.test(line));
const grokProvider = {
  id: 'grok', command: 'grok', supportsAsk: true, requiresSessionStart: true,
  interruptInput: '\x03',
  watchContextUsage: watchGrokContext,
  model: payload => payload.model_id || payload.modelId || (typeof payload.model === 'string' ? payload.model : undefined),
  streamsAgentTextFromScreen: false, finalizeOnStop: true, screenFinalFallback: false,
  screen: { ...menu, latestAgentText: () => '', hasInputPrompt, hasSettledPrompt: hasInputPrompt },
  finalText: payload => String(payload.last_assistant_message || '').trim(),
  resumeMetadata: payload => ({ handle: String(payload.session_id || '').trim(), transcriptPath: String(payload.transcript_path || '') }),
  createLaunch({ command, port, resumeHandle, agentGuide, touchUi, extraArgs = [], hookToken, grokConfigRoot }) {
    const root = grokConfigRoot || join(homedir(), '.grok');
    // Existing v1 hooks honor CLIDECK_URL and remain valid while both installations coexist.
    if (!hooks.complete(root)) {
      const result = hooks.install(root, port);
      if (!result.success) throw new Error(result.message);
    }
    const args = [];
    if (touchUi && !extraArgs.includes('--minimal')) args.push('--minimal');
    if (resumeHandle) args.push('--resume', resumeHandle);
    const userRules = [], forwarded = [];
    for (let index = 0; index < extraArgs.length; index++) {
      const arg = extraArgs[index];
      if (arg === '--rules') {
        if (typeof extraArgs[index+1] !== 'string' || extraArgs[index+1].startsWith('--')) throw new Error('--rules requires a value');
        userRules.push(extraArgs[++index]);
      } else if (arg.startsWith('--rules=')) userRules.push(arg.slice(8));
      else forwarded.push(arg);
    }
    args.push('--rules', [...userRules, agentGuide || AGENT_SESSION_GUIDE].filter(Boolean).join('\n\n'));
    return { nativeScroll: [...forwarded, ...args].includes('--minimal'), command: command || this.command, args, extraArgs: forwarded, env: { CLIDECK_GROK_LAUNCH: hookToken } };
  },
};

function rememberGrokSession(session, id) {
  if (!session.grokSessionIds) session.grokSessionIds = new Set();
  if (id) session.grokSessionIds.add(id);
}

// A new conversation id replaces the live handle before later hooks run.
// An id this process already retired cannot come back and overwrite it.
function acceptGrokSessionStart(session, id) {
  const next = String(id || '').trim();
  if (!next) return true;
  rememberGrokSession(session, session.resumeHandle);
  if (!session.resumeHandle || next === session.resumeHandle) {
    if (!session.resumeHandle) session.resumeHandle = next;
    rememberGrokSession(session, next);
    return true;
  }
  if (session.grokSessionIds.has(next)) return false;
  session.resumeHandle = next;
  rememberGrokSession(session, next);
  return true;
}

function tokensMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function handleLegacyHook(server, req, res, route, readJson) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)
    || !isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, server.host)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const envelope = await readJson(req);
    const session = server.sessions.get(envelope.clideck_id);
    if (!session || session.closed || session.provider.id !== 'grok') { res.writeHead(404).end(); return; }
    const launch = req.headers['x-clideck-launch'];
    if (!tokensMatch(launch, session.hookToken)) { res.writeHead(204).end(); return; }
    let raw = {};
    try { raw = JSON.parse(envelope.payload || '{}'); } catch {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
    if (raw.subagentType || raw.subagent_type) { res.writeHead(204).end(); return; }
    const id = String(envelope.session_id || raw.sessionId || raw.session_id || '').trim();
    if (route === 'session-start') {
      if (!acceptGrokSessionStart(session, id)) { res.writeHead(204).end(); return; }
    } else if (session.resumeHandle && id && id !== session.resumeHandle) {
      res.writeHead(204).end(); return;
    }
    const path = transcriptPath(session.cwd, id, session.launchOptions.grokConfigRoot);
    const reason = String(envelope.reason || raw.reason || '').trim();
    const assistant = route === 'stop'
      ? (raw.last_assistant_message || raw.lastAssistantMessage || (!reason || reason === 'end_turn' ? latestReply(path) : ''))
      : '';
    const payload = { ...raw, ...envelope, session_id: id, transcript_path: path, last_assistant_message: assistant };
    const metadata = grokProvider.resumeMetadata(payload);
    server.archive?.hook?.(session, route, payload, metadata);
    session.handleHook(route, payload);
    if (id && (!session.resumeHandle || id === session.resumeHandle)) {
      session.recordResumeMetadata(metadata);
      server.persistence.recordResumeMetadata(session.id, metadata);
    }
    res.writeHead(204).end();
  } catch { res.writeHead(400).end(); }
}
module.exports = { grokProvider, transcriptPath, latestReply, handleLegacyHook };
