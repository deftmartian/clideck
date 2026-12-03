const { execFile, spawnSync } = require('child_process');

// A systemd user service usually starts at boot, before the graphical login imports its display and
// agent sockets into the user manager. Fill those from the manager at spawn time so shells and agents
// started after a reboot can still reach the clipboard, browser and ssh agent.
const DESKTOP_KEYS = [
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'SSH_AUTH_SOCK',
  'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION',
];
const CACHE_MS = 30_000;
let cached = null;
let cachedAt = 0;
let refreshing = false;

function unquoteSystemdValue(raw) {
  const value = String(raw ?? '');
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (value.length >= 3 && value.startsWith("$'") && value.endsWith("'")) {
    return value.slice(2, -1).replace(/\\([\\'abfnrtv]|x[0-9a-fA-F]{2}|[0-7]{1,3})/g, (_match, seq) => {
      if (seq === '\\' || seq === "'") return seq;
      if (seq === 'n') return '\n';
      if (seq === 'r') return '\r';
      if (seq === 't') return '\t';
      if (seq === 'a') return '\x07';
      if (seq === 'b') return '\b';
      if (seq === 'f') return '\f';
      if (seq === 'v') return '\v';
      if (seq.startsWith('x')) return String.fromCharCode(parseInt(seq.slice(1), 16));
      return String.fromCharCode(parseInt(seq, 8));
    });
  }
  return value;
}

function parseManagerEnvironment(stdout) {
  const values = {};
  for (const line of String(stdout || '').split('\n')) {
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    if (at > 0 && DESKTOP_KEYS.includes(key)) values[key] = unquoteSystemdValue(line.slice(at + 1));
  }
  return values;
}

function readManagerEnvironment(run = spawnSync) {
  const result = run('systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 1000 });
  if (result.error || result.status !== 0) return {};
  return parseManagerEnvironment(result.stdout);
}

function refreshManagerEnvironmentAsync(runAsync = execFile, now = Date.now()) {
  if (refreshing) return;
  refreshing = true;
  try {
    const child = runAsync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 1000 }, (error, stdout) => {
      refreshing = false;
      cachedAt = now;
      if (!error) cached = parseManagerEnvironment(stdout);
      else if (cached === null) cached = {};
    });
    child?.unref?.();
  } catch {
    refreshing = false;
    cachedAt = now;
    if (cached === null) cached = {};
  }
}

function desktopEnvironment(base = process.env, { platform = process.platform, now = Date.now(), run, runAsync } = {}) {
  if (platform !== 'linux' || base.CLIDECK_NO_DESKTOP_ENV === '1') return {};
  if (DESKTOP_KEYS.every(key => base[key])) return {};
  if (run) {
    cached = readManagerEnvironment(run);
    cachedAt = now;
  } else if (cached === null) {
    // Only do one synchronous fallback at startup when both display variables are absent;
    // all subsequent refreshes run asynchronously so spawning sessions never blocks the event loop.
    if (!base.DISPLAY && !base.WAYLAND_DISPLAY) {
      cached = readManagerEnvironment(spawnSync);
      cachedAt = now;
    } else {
      cached = {};
      cachedAt = now;
      refreshManagerEnvironmentAsync(runAsync || execFile, now);
    }
  } else if (now - cachedAt > CACHE_MS) {
    cachedAt = now;
    refreshManagerEnvironmentAsync(runAsync || execFile, now);
  }
  const missing = {};
  for (const [key, value] of Object.entries(cached)) if (!base[key] && value) missing[key] = value;
  return missing;
}

module.exports = { desktopEnvironment, DESKTOP_KEYS, parseManagerEnvironment, unquoteSystemdValue };
