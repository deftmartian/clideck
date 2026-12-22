const { homedir } = require('os');
const { delimiter, join } = require('path');

const { isSafeCustomHandle } = require('./fork/resume-handle');
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

function augmentedPath(current = process.env.PATH || '', home = homedir()) {
  const paths = current.split(delimiter).filter(Boolean);
  const defaults = [join(home, '.local', 'bin'), join(home, '.opencode', 'bin'),
    join(process.env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) defaults.push(
    join(process.env.LOCALAPPDATA, 'agy', 'bin'), join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
  for (const path of defaults) {
    if (!paths.includes(path)) paths.push(path);
  }
  return paths.join(delimiter);
}

function parseCommand(value) {
  const parts = [];
  let current = '';
  let quote = '';
  for (const character of String(value || '').trim()) {
    if (quote) {
      if (character === quote) quote = '';
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (/\s/.test(character)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += character;
    }
  }
  if (current) parts.push(current);
  return parts;
}

// True when the command or the extra arguments hold a string argument matching `pattern`.
function hasFlag(command, extraArgs, pattern) {
  return [...parseCommand(command), ...extraArgs].some((arg) => typeof arg === 'string' && pattern.test(arg));
}

function captureToken(pattern, output) {
  if (!pattern) return '';
  const match = String(output || '').match(pattern)
    || String(output || '').replace(ANSI_ESCAPE, '').match(pattern);
  return String(match?.[1] || match?.[0] || '').trim();
}

function createCustomCommandProvider(commandConfig) {
  const native = commandConfig.providerId && require('./providers').getProvider(commandConfig.providerId);
  if (native) {
    return {
      ...native,
      createLaunch(options) {
        const [command, ...args] = parseCommand(commandConfig.command);
        const launch = native.createLaunch({ ...options, command, extraArgs: [...args, ...(options.extraArgs || [])], commandEnv: commandConfig.env });
        // Fork: a provider that consumes flags itself (Grok merges --rules) returns the remaining ones as
        // extraArgs, and those replace the command's own copy; the launch then carries none for the session.
        const forwarded = Array.isArray(launch.extraArgs);
        return {
          ...launch,
          ...(forwarded && { extraArgs: [] }),
          args: [...(launch.extraArgs || args), ...(launch.args || [])],
          env: { ...commandConfig.env, ...launch.env },
        };
      },
    };
  }
  const sessionIdPattern = commandConfig.sessionIdPattern
    ? new RegExp(commandConfig.sessionIdPattern, 'i')
    : null;
  return {
    id: 'custom-command',
    command: commandConfig.command,
    closeInput: 'exit\r',
    supportsAsk: false,
    statusFromActivity: true,
    activityIdleMs: 1500,
    streamsAgentTextFromScreen: false,
    canResume: commandConfig.canResume === true,
    captureResumeHandle(output) {
      // Fork: terminal output is untrusted text; only a plain token may become a launch argument.
      const handle = captureToken(sessionIdPattern, output);
      return isSafeCustomHandle(handle) ? handle : '';
    },
    createLaunch({ command, resumeHandle }) {
      if (resumeHandle && !isSafeCustomHandle(resumeHandle)) throw new Error('The saved resume handle is not a plain token; refusing to pass it to the command.');
      const resuming = resumeHandle && commandConfig.canResume && commandConfig.resumeCommand;
      // Fork: split first, then substitute inside each argument, so a handle (from terminal output or a
      // restored backup) can never become extra arguments.
      const [executable, ...args] = resuming
        ? parseCommand(commandConfig.resumeCommand).map((part) => part.replaceAll('{{sessionId}}', resumeHandle))
        : parseCommand(command || commandConfig.command);
      if (!executable) throw new Error('Custom command is empty.');
      if (process.platform === 'win32'
        && !/\.(?:exe|com)$/i.test(executable)
        && !/^[a-z]:\\/i.test(executable)) {
        return {
          command: process.env.COMSPEC || 'cmd.exe',
          args: ['/c', executable, ...args],
          env: { ...commandConfig.env },
        };
      }
      return { command: executable, args, env: { ...commandConfig.env } };
    },
  };
}

module.exports = {
  augmentedPath,
  captureToken,
  createCustomCommandProvider,
  hasFlag,
  parseCommand,
};
