const screen = require('./claude-screen');
const { parseCommand } = require('./custom-command');
const { ensureAntigravityHooks } = require('./fork/antigravity-hooks');

let warned = false;   // one warning per engine run, not per launch

const antigravityProvider = {
  id: 'antigravity',
  command: 'agy',
  supportsAsk: true,
  interruptInput: '\x1b',
  screen,
  statusFromActivity: true,
  activityIdleMs: 1500,
  finalizeOnActivityIdle: true,
  turnFromInput: true,
  // Fork: agy's SessionStart hook reports the conversation id (src/fork/antigravity-hooks.js). A handle stays
  // optional (resume-diagnostics): with one, a restart continues that conversation; without, agy starts fresh.
  resumeMetadata(payload) {
    const handle = String(payload && payload.conversationId || '').trim();
    if (!/^[A-Za-z0-9-]{8,128}$/.test(handle)) return null;
    return { handle, transcriptPath: String(payload.transcriptPath || '').trim() };
  },
  createLaunch({ command, resumeHandle, extraArgs = [], hookToken, antigravityConfigRoot }) {
    const args = resumeHandle && !selectsConversation(command, extraArgs) ? ['--conversation', resumeHandle] : [];
    // Only a real session launch has a hook token, and the server drops agy hooks without one; nothing else
    // (tests, previews) installs into the user's agy config.
    if (!hookToken) return { command: command || this.command, args };
    const installed = ensureAntigravityHooks({ configRoot: antigravityConfigRoot });
    if (installed.error && !warned) { warned = true; console.warn(`[antigravity] resume hook not installed (${installed.path}): ${installed.error}`); }
    return { command: command || this.command, args, env: { CLIDECK_HOOK_TOKEN: hookToken } };
  },
};

// A launcher that already picks a conversation (-c, -r, --continue, --conversation, --resume) keeps its own choice.
function selectsConversation(command, extraArgs = []) {
  return [...parseCommand(command), ...extraArgs].some((arg) => typeof arg === 'string'
    && /^(?:--(?:continue|conversation|resume)(?:=|$)|-[cr]$)/.test(arg));
}

module.exports = { antigravityProvider };
