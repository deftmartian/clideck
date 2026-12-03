// Antigravity (agy) resume capture (fork). agy has no flag to choose a conversation id up front, so CliDeck learns it
// from agy's own SessionStart hook, whose payload carries `conversationId` and `transcriptPath`.
//
// agy reads hooks from `hooks.json` in its global customization root (~/.gemini/config). Each top-level key there is
// a named hook, so CliDeck owns exactly one key, `clideck`, and never touches the others. The command is the shared
// env-driven hook helper (src/codex-hook.js): it posts to CliDeck only when the agy process runs inside a CliDeck
// session (CLIDECK_NEXT_SESSION_ID, CLIDECK_PORT and the launch's CLIDECK_HOOK_TOKEN), and exits 0 silently anywhere
// else, so agy started outside CliDeck is unaffected.
const { randomUUID } = require('crypto');
const { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } = require('fs');
const { homedir } = require('os');
const { join } = require('path');

const HOOK_NAME = 'clideck';

function defaultConfigRoot() { return join(homedir(), '.gemini', 'config'); }
function hooksPath(configRoot = defaultConfigRoot()) { return join(configRoot, 'hooks.json'); }

// agy runs the command with `sh -c`. The guard keeps it a silent no-op if this install (node or helper) is later
// removed, so a stale entry can never fail agy's SessionStart; the next CliDeck launch rewrites the paths.
function desiredHook({ nodePath = process.execPath, helperPath = join(__dirname, '..', 'codex-hook.js') } = {}) {
  const node = String(nodePath).replace(/\\/g, '/'), helper = String(helperPath).replace(/\\/g, '/');
  const command = process.platform === 'win32'
    ? `"${node}" "${helper}" session-start`
    : `[ -x "${node}" ] && [ -f "${helper}" ] || exit 0; exec "${node}" "${helper}" session-start`;
  return { SessionStart: [{ type: 'command', command, timeout: 5 }] };
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// Returns { changed, path } on success, or { error, path } and leaves the file alone: a hooks.json CliDeck cannot
// parse is the user's, and overwriting it would drop their hooks. Never throws; a failure only means no resume handle.
function ensureAntigravityHooks(options = {}) {
  let path = hooksPath(options.configRoot);
  try { path = realpathSync(path); } catch {}   // a symlinked hooks.json is updated in place, the link kept
  let hooks = {};
  try {
    hooks = JSON.parse(readFileSync(path, 'utf8'));
    if (!isObject(hooks)) return { error: 'hooks.json is not a JSON object', path };
  } catch (error) {
    if (error.code !== 'ENOENT') return { error: error.message, path };
    hooks = {};
  }
  const wanted = desiredHook(options);
  if (JSON.stringify(hooks[HOOK_NAME]) === JSON.stringify(wanted)) return { changed: false, path };
  try {
    mkdirSync(options.configRoot || defaultConfigRoot(), { recursive: true, mode: 0o700 });
    let mode = 0o600;
    try { mode = statSync(path).mode & 0o777; } catch {}
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify({ ...hooks, [HOOK_NAME]: wanted }, null, 2) + '\n', { mode });
    try { chmodSync(temp, mode); } catch {}
    renameSync(temp, path);
    return { changed: true, path };
  } catch (error) {
    return { error: error.message, path };
  }
}

module.exports = { ensureAntigravityHooks, desiredHook, hooksPath, HOOK_NAME };
