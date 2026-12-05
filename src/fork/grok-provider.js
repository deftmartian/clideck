const { homedir } = require('os');
const { join } = require('path');
const { openSync, readSync, fstatSync, closeSync } = require('fs');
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
  createLaunch({ command, resumeHandle, agentGuide, touchUi, extraArgs = [], hookToken, grokConfigRoot }) {
    const root = grokConfigRoot || join(homedir(), '.grok');
    // Only a real session launch has a hook token (the server drops Grok hooks without one); tests and previews
    // must not install into the user's Grok config.
    if (hookToken && !hooks.complete(root)) {
      const result = hooks.install(root);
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
    return {
      nativeScroll: [...forwarded, ...args].includes('--minimal'),
      command: command || this.command,
      args,
      // Fork: Grok consumes --rules itself, so it returns the user's remaining flags as extraArgs and the
      // custom-command wrapper uses them in place of its own copy of the command's arguments.
      extraArgs: forwarded,
      env: hookToken ? { CLIDECK_HOOK_TOKEN: hookToken } : {},
    };
  },
  // Called by the generic hook route (src/server.js) before the payload is archived or handled: returns the
  // normalized payload, or null to drop the hook (subagent, stale conversation id).
  prepareHook(session, route, hook) {
    const raw = hook && typeof hook === 'object' && !Array.isArray(hook) ? hook : {};
    if (raw.subagentType || raw.subagent_type) return null;
    const id = String(raw.sessionId || raw.session_id || '').trim();
    if (route === 'session-start') {
      if (!acceptGrokSessionStart(session, id)) return null;
    } else if (session.resumeHandle && id && id !== session.resumeHandle) {
      return null;
    }
    const path = transcriptPath(session.cwd, id, session.launchOptions.grokConfigRoot);
    const reason = String(raw.reason || '').trim();
    const assistant = route === 'stop'
      ? (raw.last_assistant_message || raw.lastAssistantMessage || (!reason || reason === 'end_turn' ? latestReply(path) : ''))
      : '';
    return { ...raw, session_id: id, transcript_path: path, last_assistant_message: assistant };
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

module.exports = { grokProvider, transcriptPath, latestReply };
