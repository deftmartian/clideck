const { existsSync, readFileSync } = require('fs');
const { join } = require('path');
const { writeAtomicJson } = require('./atomic-json');

// Grok runs the shared env-driven hook helper (src/codex-hook.js), exactly as Antigravity does: the helper posts to
// /hooks/<session>/<route> with the launch's CLIDECK_HOOK_TOKEN, and exits 0 silently outside a CliDeck session.
// Stop is on the turn path, so the helper must exit 0: Grok exit 2 blocks the stop.
// Notification is only the idle_prompt backstop, not every notification.
const EVENTS = {
  UserPromptSubmit: 'start',
  Stop: 'stop',
  StopFailure: 'stop-failure',
  StopCancelled: 'stop-cancelled',
  SessionStart: 'session-start',
  SessionEnd: 'session-end',
  Notification: 'idle',
  PreToolUse: 'menu',
};
const HELPER = 'codex-hook.js';
const PROVIDER = 'grok';   // third argument: the helper sends it as X-Clideck-Provider
// Earlier fork releases ran their own helper (bin/grok-hook.js, route /hook/grok/*); install() replaces those entries.
const OWN_COMMAND = /grok-hook\.js|codex-hook\.js/;

function configPath(configRoot) {
  return join(configRoot, 'hooks', 'clideck.json');
}

function extractQuotedPath(command, needle) {
  const parts = String(command || '').match(/"([^"]+)"/g) || [];
  for (const part of parts) {
    const value = part.slice(1, -1);
    if (value.includes(needle)) return value;
  }
  return '';
}

// The words after the quoted helper path, for example ['stop'].
function parseHookSuffix(command, helperPath) {
  const normalizedCommand = String(command || '').replace(/\\/g, '/');
  const normalizedPath = helperPath.replace(/\\/g, '/');
  const quotedIdx = normalizedCommand.indexOf(`"${normalizedPath}"`);
  if (quotedIdx < 0) return null;
  return normalizedCommand.slice(quotedIdx + normalizedPath.length + 2).trim().split(/\s+/).filter(Boolean);
}

function readSettings(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const settings = JSON.parse(text);
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(settings) || (settings.hooks !== undefined && !object(settings.hooks))) {
    throw new Error('Expected a settings object with a hooks object');
  }
  for (const entries of Object.values(settings.hooks || {})) {
    if (!Array.isArray(entries) || entries.some(entry => !object(entry) || !Array.isArray(entry.hooks)
      || entry.hooks.some(hook => !object(hook)
        || (hook.command !== undefined && typeof hook.command !== 'string')
        || (hook.url !== undefined && typeof hook.url !== 'string')))) {
      throw new Error('Expected hook entries containing arrays of hook objects');
    }
  }
  return settings;
}

function probeSettings(path) {
  try { return readSettings(path); } catch { return {}; }
}

// True when every event runs an existing helper with its route. The helper path may belong to another CliDeck
// install, so only its existence is checked.
function complete(configRoot) {
  const hooks = probeSettings(configPath(configRoot)).hooks || {};
  return Object.entries(EVENTS).every(([event, route]) => hooks[event]?.some(entry => {
    if (event === 'Notification' && entry.matcher !== 'idle_prompt') return false;
    return entry.hooks?.some(hook => {
      const path = extractQuotedPath(hook.command, HELPER);
      const node = String(hook.command || '').match(/^"([^"]+)"/)?.[1];
      if (!path || !node || !existsSync(node) || !existsSync(path)) return false;
      const suffix = parseHookSuffix(hook.command, path);
      return Boolean(suffix && suffix.length === 2 && suffix[0] === route && suffix[1] === PROVIDER);
    });
  }));
}

function withoutCliDeckHooks(entries) {
  return (entries || [])
    .map(entry => ({
      ...entry,
      hooks: (entry.hooks || []).filter(hook => !OWN_COMMAND.test(hook.command || '') && !hook.url?.includes('/hook/grok/')),
    }))
    .filter(entry => entry.hooks.length);
}

function install(configRoot, options = {}) {
  const path = configPath(configRoot);
  let settings;
  try { settings = readSettings(path); } catch (error) {
    return { success: false, message: `Cannot read ${path}: ${error.message}` };
  }
  const hooks = settings.hooks || {};
  const helperPath = String(options.helperPath || join(__dirname, '..', HELPER)).replace(/\\/g, '/');
  const nodePath = String(options.nodePath || process.execPath).replace(/\\/g, '/');
  const hookCmd = route => `"${nodePath}" "${helperPath}" ${route} ${PROVIDER}`;
  const clideckHook = (event, route) => ({
    ...(event === 'Notification' ? { matcher: 'idle_prompt' } : {}),
    hooks: [{ type: 'command', command: hookCmd(route), timeout: 5 }],
  });
  const has = (arr, event, route) => arr?.some(entry => {
    if (event === 'Notification' && entry.matcher !== 'idle_prompt') return false;
    return entry.hooks?.some(hook => hook.command === hookCmd(route));
  });

  const hooksAlready = Object.entries(EVENTS).every(([event, route]) => has(hooks[event], event, route));
  if (hooksAlready) return { success: true, message: 'Already configured' };

  for (const [event, route] of Object.entries(EVENTS)) {
    hooks[event] = [...withoutCliDeckHooks(hooks[event]), clideckHook(event, route)];
  }
  settings.hooks = hooks;
  writeAtomicJson(path, settings);
  return { success: true, message: `Added CliDeck hooks to ${path}` };
}

// True when the CliDeck-named hooks file exists and holds an entry CliDeck wrote (its helper or its old URL).
function hasCliDeckEntries(configRoot) {
  const hooks = probeSettings(configPath(configRoot)).hooks || {};
  return Object.values(hooks).some(entries => Array.isArray(entries) && entries.some(entry => (entry.hooks || [])
    .some(hook => OWN_COMMAND.test(hook.command || '') || String(hook.url || '').includes('/hook/grok/'))));
}

module.exports = { configPath, complete, install, hasCliDeckEntries };
