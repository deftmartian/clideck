// Up to 2.7.0-fork.20 CliDeck learned agy's conversation id from one global hook: the `clideck` key in
// ~/.gemini/config/hooks.json. Since upstream 2.8 each launch carries its own hooks (src/antigravity-provider.js), so
// that entry would report every SessionStart twice. Startup removes it. Other keys belong to the user and stay.
const { readFileSync, realpathSync } = require('fs');
const { homedir } = require('os');
const { join } = require('path');
const { writeAtomicJson } = require('./atomic-json');

const HOOK_NAME = 'clideck';
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function hooksPath(configRoot = join(homedir(), '.gemini', 'config')) { return join(configRoot, 'hooks.json'); }

// Only the shape CliDeck wrote: a lone SessionStart that runs the shared hook helper.
function isOldEntry(entry) {
  return isObject(entry) && Object.keys(entry).length === 1 && Array.isArray(entry.SessionStart)
    && entry.SessionStart.length === 1 && /codex-hook\.js"?\s+session-start\b/.test(entry.SessionStart[0]?.command || '');
}

// Returns { changed, path }, or { error, path } and leaves the file alone. Never throws, never creates the file.
function removeOldAntigravityHook({ configRoot } = {}) {
  let path = hooksPath(configRoot);
  try { path = realpathSync(path); } catch {}   // a symlinked hooks.json is updated in place, the link kept
  try {
    const hooks = JSON.parse(readFileSync(path, 'utf8'));
    if (!isObject(hooks) || !isOldEntry(hooks[HOOK_NAME])) return { changed: false, path };
    const { [HOOK_NAME]: _old, ...rest } = hooks;
    writeAtomicJson(path, rest);
    return { changed: true, path };
  } catch (error) {
    return error.code === 'ENOENT' ? { changed: false, path } : { error: error.message, path };
  }
}

module.exports = { removeOldAntigravityHook, hooksPath, HOOK_NAME };
