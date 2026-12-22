const { writeFileSync, unlinkSync } = require('fs');
const { join } = require('path');
const { tmpdir } = require('os');
const { randomUUID } = require('crypto');
const { shellQuote } = require('./fork/shell-quote');

function createClaudeSettings(port, sessionId, serverUrl = '') {
  const node = process.execPath.replace(/\\/g, '/');
  const script = join(__dirname, 'claude-hook.js').replace(/\\/g, '/');
  const command = (route) => `${shellQuote(node)} ${shellQuote(script)} ${port} ${sessionId} ${route}`
    + (serverUrl ? ` ${shellQuote(serverUrl)}` : '');
  const hook = (route) => ({
    hooks: [{ type: 'command', command: command(route), timeout: 5 }],
  });
  const settings = {
    theme: 'auto',
    statusLine: {
      type: 'command',
      command: command('context'),
    },
    hooks: {
      UserPromptSubmit: [hook('start')],
      Stop: [hook('stop')],
      StopFailure: [hook('stop-failure')],
      SessionStart: [hook('session-start')],
      SessionEnd: [hook('session-end')],
      PreToolUse: [hook('menu')],
      // PreToolUse fires before a permission dialog is drawn; these fire once it is on screen.
      Notification: [
        { matcher: 'idle_prompt', ...hook('idle') },
        { matcher: 'permission_prompt', ...hook('menu') },
        { matcher: 'elicitation_dialog', ...hook('menu') },
      ],
    },
  };
  const path = join(tmpdir(), `clideck-next-${process.pid}-${randomUUID()}.json`);
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return path;
}

function removeClaudeSettings(path) {
  try {
    unlinkSync(path);
  } catch {}
}

module.exports = { createClaudeSettings, removeClaudeSettings };
