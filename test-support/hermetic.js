'use strict';
// Preloaded into every node:test process (`node --require ./test-support/hermetic.js --test`).
// Gives each test process a private root and a scrubbed environment so a test can never reach the
// maintainer's home directory, shell rc files or history, git config, provider configs, live engine
// or the npm registry. Temp dirs made through os.tmpdir() land under the private root and are removed
// when the process exits. Tests that need a different value pass an explicit env to what they spawn.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clideck-test-'));
const home = path.join(root, 'home');
const tmp = path.join(root, 'tmp');
fs.mkdirSync(home);
fs.mkdirSync(tmp);

for (const key of Object.keys(process.env)) {
  if (/^CLIDECK_/.test(key) || key === 'PORT') delete process.env[key];
}
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  TMPDIR: tmp,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_DATA_HOME: path.join(home, '.local', 'share'),
  XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_STATE_HOME: path.join(home, '.local', 'state'),
  SHELL: '/bin/sh',
  HISTFILE: '/dev/null',
  // Nothing may reach a live engine: the CLI defaults to port 4000 when no URL is set. Port 1 is
  // closed on every supported system. Tests that want an engine pass their own CLIDECK_URL.
  CLIDECK_URL: 'http://127.0.0.1:1',
  NPM_CONFIG_OFFLINE: 'true',
  npm_config_offline: 'true',
  // The user's and the system's git config (signing, hooks, fsmonitor) must not influence a test.
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  CLIDECK_TEST_HERMETIC: '1',
});
// In-process guard: a test may only connect to loopback or a unix socket. Anything else (an update
// check, a registry call, a provider API) fails loudly instead of leaving the machine.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
function isLocal(host) {
  return !host || host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0' ||
    /^127\./.test(host) || host === '[::1]';
}
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = args[0];
  const options = Array.isArray(first) ? first[0] : first;
  if (options && typeof options === 'object' && !options.path && !isLocal(options.host)) {
    const error = new Error(`hermetic test guard: refused connection to ${options.host}`);
    error.code = 'EHERMETIC';
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

process.on('exit', () => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});
