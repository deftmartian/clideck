const { providerInstaller } = require('./provider-installer');
const { existsSync, readdirSync } = require('fs');
const { homedir } = require('os');
const { basename, join } = require('path');
const { randomUUID } = require('crypto');
const { hasFlag } = require('./custom-command');
const { AGENT_SESSION_GUIDE, hasClaudeSystemPrompt } = require('./agent-session-guide');
const screen = require('./claude-screen');
const { createClaudeSettings, removeClaudeSettings } = require('./claude-settings');
const { claudeContextUsage } = require('./context-usage');

const claudeProvider = {
  id: 'claude-code',
  ...providerInstaller(
    'curl -fsSL https://claude.ai/install.sh | bash',
    'irm https://claude.ai/install.ps1 | iex',
  ),
  command: 'claude',
  supportsAsk: true,
  resetCommand: '/clear',
  closeInput: '\x04\x04',
  interruptInput: '\x1b',
  // Esc before any reply puts the message back in the input box.
  restoresInterruptedPrompt: true,
  // Stop supplies the canonical reply; the screen remains preview/menu input, never final-message truth.
  finalizeOnStop: true,
  screenFinalFallback: false,
  requiresResumeTranscript: true,
  screen,
  requiresSessionStart: true,
  contextUsage: claudeContextUsage,
  toolTask(payload) {
    if (!payload.agent_id && payload.tool_name === 'TaskCreate') {
      return payload.tool_input?.activeForm || payload.tool_input?.subject;
    }
  },
  model: (payload) => payload.model?.display_name || payload.model?.id,
  finalText(payload) {
    return String(payload.last_assistant_message || '').trim();
  },
  userText(payload) {
    return typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  },
  promptEchoMatches(expected, actual) {
    // Claude expands large pastes into matching marker-only lines in hooks.
    // Normalize only the native echo, never the user's original message.
    const expanded = actual.replace(/^<pasted_content id="([0-9a-f]{4})">\r?\n([\s\S]*?)\r?\n<\/pasted_content id="\1">$/gm,
      (whole, id, content) => /^<\/?pasted_content /m.test(content) ? whole : content);
    return expected === expanded;
  },
  resumeMetadata(payload) {
    const transcriptPath = String(payload.transcript_path || '').trim();
    const transcriptId = transcriptPath ? basename(transcriptPath, '.jsonl') : '';
    return {
      handle: transcriptId || String(payload.session_id || '').trim(),
      transcriptPath,
    };
  },
  createLaunch({ command, port, sessionId, resumeHandle, agentGuide, extraArgs = [], serverUrl, hookToken,
    resumeTranscriptPath, resumeAnswered, claudeConfigDir, commandEnv }) {
    const settingsPath = createClaudeSettings(port, sessionId, serverUrl);
    const args = ['--settings', settingsPath];
    if (!hasClaudeSystemPrompt(command, extraArgs)) {
      args.push('--append-system-prompt', agentGuide || AGENT_SESSION_GUIDE);
    }
    // Choose the conversation id up front so the session is resumable even if no hook reaches CliDeck.
    let sessionHandle = '';
    // Fork: the handle above is saved before Claude writes anything. Claude reports its transcript path from
    // SessionStart on, but writes the file only at the first prompt, so a session restarted before that has no
    // conversation to resume (`claude --resume` answers "No conversation found"). Claim the same id again instead.
    if (resumeHandle) {
      const unwritten = unwrittenConversation({ handle: resumeHandle, transcriptPath: resumeTranscriptPath, answered: resumeAnswered,
        configDir: claudeConfigDir || commandEnv?.CLAUDE_CONFIG_DIR, keepsOwnChoice: selectsConversation(command, extraArgs) });
      args.push(unwritten ? '--session-id' : '--resume', resumeHandle);
    }
    else if (!selectsConversation(command, extraArgs)) {
      sessionHandle = randomUUID();
      args.push('--session-id', sessionHandle);
    }
    return {
      command: command || this.command,
      args,
      cleanup: () => removeClaudeSettings(settingsPath),
      env: { CLIDECK_HOOK_TOKEN: hookToken || '' },
      ...(sessionHandle && { resumeHandle: sessionHandle }),
    };
  },
};

// `transcriptPath` is the saved path: a string once a hook reported one, undefined when unknown. A session that
// ever answered has a transcript to resume (if Claude's own cleanup removed it, a fresh id would hide the loss),
// and a launcher that chose its own conversation flag keeps that choice (Claude refuses --session-id with --resume).
function unwrittenConversation({ handle, transcriptPath, answered, configDir, keepsOwnChoice }) {
  if (answered || keepsOwnChoice || typeof transcriptPath !== 'string' || handle !== basename(handle)) return false;
  if (transcriptPath) return !existsSync(transcriptPath);
  const projects = join(configDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  try {
    return !readdirSync(projects).some((folder) => existsSync(join(projects, folder, `${handle}.jsonl`)));
  } catch {
    return true;
  }
}

function selectsConversation(command, extraArgs = []) {
  return hasFlag(command, extraArgs, /^(?:--(?:resume|continue|session-id|from-pr)(?:=|$)|-[rc]$)/);
}

module.exports = { claudeProvider };
