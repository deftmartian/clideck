'use strict';
// CLIDECK_OFFLINE: a mechanical network kill switch for CliDeck itself (fork).
//
// When set at engine start, the engine, its plugin workers and the helper processes
// it spawns cannot reach the network. Agent sessions are untouched: node-pty starts
// them through its native addon (not child_process), and src/pty.js strips these
// variables from their environment.
//
// Enforcement layers, lowest first:
//   1. In-process sockets: TCP/UDP handle connects and sends are refused unless the
//      final IP literal is loopback. Pipes (unix sockets) are untouched.
//   2. In-process DNS: c-ares queries are refused outright; getaddrinfo lookups are
//      refused for anything but `localhost` and IP literals, so no query leaves.
//   3. Worker threads start with this module preloaded (forced offline).
//   4. child_process: every child runs in an empty network namespace
//      (`unshare --user --map-current-user --net`) unless the call site marks it with
//      NETWORK_EXEMPT and a reason (loopback-serving helpers, desktop hand-off).
//      `fork()` children get this module preloaded instead.
// Startup self-tests refuse to start offline if any layer is not in force.
//
// Limits: native addons or code that digs out raw handles can still bypass layers
// 1–2; exempt children are trusted; the browser is constrained only by CSP.

const ENV = 'CLIDECK_OFFLINE';
const MONITORS_ENV = 'CLIDECK_OFFLINE_ALLOW_MONITORS';
const STRIP_FROM_AGENTS = [ENV, MONITORS_ENV];
const NETWORK_EXEMPT = Symbol('clideck.networkExempt');
const PRELOAD = require('path').join(__dirname, 'network-guard-preload.js');
const NAMESPACE_ARGS = ['--user', '--map-current-user', '--net', '--'];
const BLOCKED_CODE = 'ECLIDECKOFFLINE';
const UV_EACCES = -(require('os').constants.errno.EACCES);
const MAX_LOGGED = 100;
const { promisify } = require('util');

const state = { offline: false, installed: false, warning: '', allowMonitors: false, unshare: '' };
const logged = new Set();

function parseOffline(value) {
  if (value === undefined || value === null) return { offline: false };
  const text = String(value).trim().toLowerCase();
  if (!text || ['0', 'false', 'off', 'no'].includes(text)) return { offline: false };
  if (['1', 'true', 'on', 'yes'].includes(text)) return { offline: true };
  // Fail closed: an unrecognised value still means offline.
  return { offline: true, warning: `${ENV}=${JSON.stringify(String(value))} is not a recognised value; treating it as on.` };
}

function isLoopbackIpv6(value) {
  const base = value.replace(/%[^%]+$/, '');
  if (base === '::1' || base === '0:0:0:0:0:0:0:1') return true;
  const mapped = value.match(/^(?:0:0:0:0:0:ffff:|::ffff:)(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  return Boolean(mapped && require('net').isIPv4(mapped[1]));
}

function isLoopbackIp(address) {
  const value = String(address || '').toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    return isLoopbackIpv6(value.slice(1, -1));
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) {
    return require('net').isIPv4(value);
  }
  return isLoopbackIpv6(value);
}

// A lookup of an IP literal never leaves the process (and covers wildcard binds such as 0.0.0.0);
// where such an address may connect is decided at the socket layer.
// Zero stripping here: crafted strings with `%zone`, brackets, or trailing dots never reach getaddrinfo.
function lookupAllowed(hostname) {
  const value = String(hostname || '');
  if (value.includes('%')) return false;
  return require('net').isIP(value) !== 0 || value.toLowerCase() === 'localhost';
}

function report(kind, target) {
  if (state.selfTesting) return;
  const key = `${kind} ${target}`;
  if (logged.has(key) || logged.size >= MAX_LOGGED) return;
  logged.add(key);
  process.emitWarning(`CliDeck offline mode (${ENV}) blocked ${kind} ${target}`, { code: BLOCKED_CODE });
}

function offlineError(kind, target) {
  report(kind, target);
  const error = new Error(`CliDeck offline mode (${ENV}) blocked ${kind} ${target}`);
  error.code = BLOCKED_CODE;
  return error;
}

function patchSockets() {
  const { TCP } = process.binding('tcp_wrap');
  for (const name of ['connect', 'connect6']) {
    const original = TCP.prototype[name];
    TCP.prototype[name] = function guardedConnect(req, address, port, ...rest) {
      if (!isLoopbackIp(address)) { report('connection to', `${address}:${port}`); return UV_EACCES; }
      return original.call(this, req, address, port, ...rest);
    };
  }
  const { UDP } = process.binding('udp_wrap');
  for (const name of ['connect', 'connect6']) {
    const original = UDP.prototype[name];
    UDP.prototype[name] = function guardedUdpConnect(address, port, ...rest) {
      if (!isLoopbackIp(address)) { report('UDP association with', `${address}:${port}`); return UV_EACCES; }
      return original.call(this, address, port, ...rest);
    };
  }
  for (const name of ['send', 'send6']) {
    const original = UDP.prototype[name];
    // Unconnected: send(req, list, count, port, address, hasCallback). Connected sockets omit
    // port/address; their peer already passed the connect check above.
    UDP.prototype[name] = function guardedUdpSend(...args) {
      if (typeof args[4] === 'string' && !isLoopbackIp(args[4])) {
        report('UDP datagram to', `${args[4]}:${args[3]}`); return UV_EACCES;
      }
      return original.apply(this, args);
    };
  }
  for (const name of ['addMembership', 'addSourceSpecificMembership']) {
    if (typeof UDP.prototype[name] !== 'function') continue;
    UDP.prototype[name] = function guardedUdpMulticast(address, ...rest) {
      const target = name === 'addSourceSpecificMembership' ? `${address}->${rest[0]}` : String(address);
      report('UDP multicast membership for', target);
      return UV_EACCES;
    };
  }
}

function patchDns() {
  const cares = process.binding('cares_wrap');
  for (const name of Object.getOwnPropertyNames(cares.ChannelWrap.prototype)) {
    if (!/^query|^getHostByAddr$/.test(name)) continue;
    cares.ChannelWrap.prototype[name] = function guardedQuery(req, hostname) {
      report('DNS query for', String(hostname)); return UV_EACCES;
    };
  }
  // lib/dns reads these binding functions at call time, so this also covers lookups made through
  // references to dns.lookup taken before install.
  const getaddrinfo = cares.getaddrinfo;
  cares.getaddrinfo = function guardedGetaddrinfo(req, hostname, ...rest) {
    if (!lookupAllowed(hostname)) { report('DNS lookup for', String(hostname)); return UV_EACCES; }
    return getaddrinfo.call(this, req, hostname, ...rest);
  };
  const getnameinfo = cares.getnameinfo;
  cares.getnameinfo = function guardedGetnameinfo(req, address, ...rest) {
    if (!isLoopbackIp(address)) { report('reverse lookup for', String(address)); return UV_EACCES; }
    return getnameinfo.call(this, req, address, ...rest);
  };
  const dns = require('dns');
  const lookup = dns.lookup;
  dns.lookup = function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    // Let Node raise its own argument errors (missing callback and the like).
    if (typeof callback !== 'function') return lookup.call(this, hostname, options, callback);
    if (!lookupAllowed(hostname)) {
      const error = offlineError('DNS lookup for', String(hostname));
      process.nextTick(callback, error);
      return {};
    }
    return options === undefined ? lookup.call(this, hostname, callback) : lookup.call(this, hostname, options, callback);
  };
  // util.promisify(dns.lookup) must keep Node's { address, family } shape and stay guarded.
  dns.lookup[promisify.custom] = (hostname, options) => new Promise((resolve, reject) => {
    dns.lookup(hostname, options, (error, address, family) => {
      if (error) reject(error);
      else resolve(options && typeof options === 'object' && options.all ? address : { address, family });
    });
  });
  const lookupService = dns.lookupService;
  dns.lookupService = function guardedLookupService(address, port, callback) {
    if (typeof callback !== 'function') return lookupService.call(this, address, port, callback);
    if (!isLoopbackIp(address)) { process.nextTick(callback, offlineError('reverse lookup for', `${address}:${port}`)); return; }
    return lookupService.call(this, address, port, callback);
  };
  const promises = dns.promises;
  const promiseLookup = promises.lookup;
  promises.lookup = function guardedPromiseLookup(hostname, options) {
    if (!lookupAllowed(hostname)) return Promise.reject(offlineError('DNS lookup for', String(hostname)));
    return promiseLookup.call(this, hostname, options);
  };
  const promiseLookupService = promises.lookupService;
  promises.lookupService = function guardedPromiseLookupService(address, port) {
    if (!isLoopbackIp(address)) return Promise.reject(offlineError('reverse lookup for', `${address}:${port}`));
    return promiseLookupService.call(this, address, port);
  };
}

// Like Node's own fork(): an inherited `-e/-p <code>` must not be passed on, or every child
// re-runs the parent's script (which forks again).
function inheritedExecArgv(explicit) {
  if (Array.isArray(explicit)) return [...explicit];
  const execArgv = [...process.execArgv];
  if (process._eval != null) {
    const index = execArgv.lastIndexOf(process._eval);
    if (index > 0) execArgv.splice(index - 1, 2);
  }
  return execArgv;
}

function patchWorkers() {
  const threads = require('worker_threads');
  const Original = threads.Worker;
  // Process-wide node flags (--max-old-space-size, --expose-gc …) are rejected in a Worker's explicit
  // execArgv. When the caller gave none, fall back to the preload alone, which is always valid.
  function workerOptions(options) {
    const execArgv = inheritedExecArgv(options.execArgv);
    if (!hasPreload(execArgv)) execArgv.unshift('--require', PRELOAD);
    return { ...options, execArgv };
  }
  class GuardedWorker extends Original {
    constructor(filename, options = {}) {
      const given = options || {};
      try { super(filename, workerOptions(given)); }
      catch (error) {
        if (error?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV' || Array.isArray(given.execArgv)) throw error;
        super(filename, { ...given, execArgv: ['--require', PRELOAD] });
      }
    }
  }
  threads.Worker = GuardedWorker;
  // Loader hooks run on an internal thread that never goes through Worker, so it would start unguarded.
  const moduleApi = require('module');
  if (typeof moduleApi.register === 'function') {
    moduleApi.register = function guardedRegister() {
      throw offlineError('module.register() loader hooks (they run on an unguarded thread):', 'refused');
    };
  }
}

// The preload counts only when it is at position 0, before any other `-r` or `--` separator.
function hasPreload(execArgv) {
  return ((execArgv[0] === '--require' || execArgv[0] === '-r') && execArgv[1] === PRELOAD)
    || execArgv[0] === `--require=${PRELOAD}`;
}

function exemptReason(options) {
  const reason = options && typeof options === 'object' ? options[NETWORK_EXEMPT] : undefined;
  return typeof reason === 'string' && reason.trim() ? reason : '';
}

function withoutExemption(options) {
  if (!options || typeof options !== 'object' || !(NETWORK_EXEMPT in options)) return options;
  const { [NETWORK_EXEMPT]: _reason, ...rest } = options;
  return rest;
}

// Mirror child_process's own argument shapes: (file, args?, options?, callback?).
function splitArgs(args) {
  const [file, ...rest] = args;
  let list = [];
  if (Array.isArray(rest[0])) list = rest.shift();
  else if (rest[0] == null && rest.length > 1) rest.shift();
  let options;
  if (rest[0] == null || (typeof rest[0] === 'object' && typeof rest[0] !== 'function')) options = rest.shift();
  return { file, list, options, tail: rest };
}

function shellOf(options) {
  return typeof options?.shell === 'string' && options.shell ? options.shell : '/bin/sh';
}

function resolveCwd(cwd) {
  if (!cwd) return process.cwd();
  if (cwd instanceof URL) return require('url').fileURLToPath(cwd);
  return String(cwd);
}

function findExecutable(name, pathValue, cwd) {
  const { accessSync, statSync, constants } = require('fs');
  const { join, isAbsolute, resolve } = require('path');
  const usable = candidate => {
    try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; }
  };
  const target = String(name);
  if (target.includes('/')) {
    const resolved = isAbsolute(target) ? target : resolve(resolveCwd(cwd), target);
    return usable(resolved) ? resolved : '';
  }
  for (const directory of String(pathValue || '').split(':')) {
    if (directory && usable(join(directory, target))) return join(directory, target);
  }
  return '';
}

// A missing target keeps Node's own ENOENT ('error' event / err.code === 'ENOENT') instead of
// unshare's exit 127: spawn the original name with an empty search path, so nothing can run.
const NO_PATH = '/nonexistent/clideck-offline';

function namespaced(file, list, options) {
  if (options?.shell) {
    const { shell: _shell, ...rest } = options;
    return { file: state.unshare, list: [...NAMESPACE_ARGS, shellOf(options), '-c', [file, ...list].join(' ')], options: rest };
  }
  const pathValue = options?.env
    ? (options.env.PATH !== undefined ? options.env.PATH : '/usr/bin:/bin')
    : process.env.PATH;
  const target = findExecutable(String(file), pathValue, options?.cwd);
  if (!target) {
    const env = { ...(options?.env || process.env), PATH: NO_PATH };
    return { file: String(file).includes('/') ? `${NO_PATH}/${require('path').basename(String(file))}` : file, list, options: { ...options, env } };
  }
  return { file: state.unshare, list: [...NAMESPACE_ARGS, target, ...list], options };
}

function patchChildProcess() {
  const childProcess = require('child_process');
  const original = Object.fromEntries(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']
    .map(name => [name, childProcess[name]]));
  state.originalSpawnSync = original.spawnSync;

  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    childProcess[name] = function guardedFileSpawn(...args) {
      const call = splitArgs(args);
      if (exemptReason(call.options)) {
        return original[name].call(this, call.file, call.list, withoutExemption(call.options), ...call.tail);
      }
      const next = namespaced(call.file, call.list, call.options);
      return original[name].call(this, next.file, next.list, next.options, ...call.tail);
    };
  }
  for (const name of ['exec', 'execSync']) {
    const fileName = name === 'exec' ? 'execFile' : 'execFileSync';
    childProcess[name] = function guardedShell(command, options, ...tail) {
      if (typeof options === 'function') { tail = [options, ...tail]; options = undefined; }
      if (exemptReason(options)) return original[name].call(this, command, withoutExemption(options), ...tail);
      const { shell: _shell, ...rest } = options || {};
      return original[fileName].call(this, state.unshare, [...NAMESPACE_ARGS, shellOf(options), '-c', String(command)], rest, ...tail);
    };
  }
  // util.promisify(execFile/exec) must keep Node's { stdout, stderr } shape (and .child) while staying guarded.
  for (const name of ['execFile', 'exec']) {
    const guarded = childProcess[name];
    guarded[promisify.custom] = (...args) => {
      let child;
      const promise = new Promise((resolve, reject) => {
        child = guarded(...args, (error, stdout, stderr) => {
          if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
          else resolve({ stdout, stderr });
        });
      });
      promise.child = child;
      return promise;
    };
  }
  childProcess.fork = function guardedFork(modulePath, args, options) {
    if (!Array.isArray(args)) { options = args; args = []; }
    // A foreign execPath would ignore the preload; refuse rather than run it unguarded.
    if (options?.execPath && options.execPath !== process.execPath) {
      throw offlineError('fork() with a foreign execPath:', String(options.execPath));
    }
    const execArgv = inheritedExecArgv(options?.execArgv);
    if (!hasPreload(execArgv)) execArgv.unshift('--require', PRELOAD);
    const cleanOptions = withoutExemption(options);
    const env = { ...(cleanOptions?.env || process.env) };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'NODE_OPTIONS') delete env[key];
    }
    return original.fork.call(this, modulePath, args, { ...cleanOptions, env, execArgv });
  };
}

function selfTest() {
  const failures = [];
  state.selfTesting = true;   // the probe below is expected to be blocked; don't report it
  try {
    try {
      const { TCP, TCPConnectWrap, constants } = process.binding('tcp_wrap');
      const handle = new TCP(constants.SOCKET);
      const result = handle.connect(new TCPConnectWrap(), '192.0.2.1', 9);
      handle.close();
      if (result !== UV_EACCES) failures.push('TCP connects are not intercepted');
    } catch (error) { failures.push(`TCP self-test failed: ${error.message}`); }
    try {
      const { UDP } = process.binding('udp_wrap');
      if (UDP.prototype.send.name !== 'guardedUdpSend') failures.push('UDP sends are not intercepted');
    } catch (error) { failures.push(`UDP self-test failed: ${error.message}`); }
    if (require('dns').lookup.name !== 'guardedLookup' || process.binding('cares_wrap').getaddrinfo.name !== 'guardedGetaddrinfo') {
      failures.push('DNS lookups are not intercepted');
    }
    if (require('worker_threads').Worker.name !== 'GuardedWorker') failures.push('worker threads are not guarded');
    if (require('worker_threads').isMainThread) {
      if (process.platform !== 'linux') failures.push('helper-process isolation needs Linux network namespaces');
      else {
        const probe = state.unshare ? state.originalSpawnSync(state.unshare, [...NAMESPACE_ARGS, '/bin/true'], { stdio: 'ignore', timeout: 5000 }) : { status: -1 };
        if (probe.status !== 0) failures.push('`unshare --user --map-current-user --net` is unavailable, so helper processes cannot be isolated');
      }
      if (require('child_process').spawn.name !== 'guardedFileSpawn') failures.push('child processes are not guarded');
    }
  } finally {
    state.selfTesting = false;
  }
  if (failures.length) {
    throw new Error(`${ENV} is set, but offline mode could not be enforced: ${failures.join('; ')}. CliDeck did not start.`);
  }
}

function install({ env = process.env, force = false } = {}) {
  if (state.installed) return state;
  const parsed = force ? { offline: true } : parseOffline(env[ENV]);
  state.offline = parsed.offline;
  state.warning = parsed.warning || '';
  // Only an explicit true value grants it: parseOffline reads an unknown value as on, which is the wrong way here.
  state.allowMonitors = state.offline && ['1', 'true', 'on', 'yes'].includes(String(env[MONITORS_ENV] ?? '').trim().toLowerCase());
  if (!state.offline) return state;
  state.unshare = findExecutable('unshare', process.env.PATH) || findExecutable('unshare', '/usr/bin:/bin:/usr/sbin:/sbin');
  patchSockets();
  patchDns();
  patchWorkers();
  patchChildProcess();
  // ESM `import { spawn } from 'node:child_process'` and friends read these live bindings.
  require('module').syncBuiltinESMExports();
  state.installed = true;
  selfTest();
  if (state.warning) process.emitWarning(state.warning, { code: BLOCKED_CODE });
  return state;
}

function offline() { return state.offline; }

// For src/pty.js: agent sessions never inherit the switch.
function stripAgentEnv(env) {
  const next = { ...env };
  for (const key of Object.keys(next)) if (STRIP_FROM_AGENTS.includes(key.toUpperCase())) delete next[key];
  return next;
}

// Browser half: same-origin only while offline. 'self' covers the engine's ws:// origin.
const OFFLINE_DIRECTIVES = [
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' data: blob:",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "webrtc 'block'",
];
// No plugins or <object>/<embed> either. A PDF response is the exception: the browser's viewer is an embedded object.
const OFFLINE_CSP = [...OFFLINE_DIRECTIVES, "object-src 'none'"].join('; ');
const OFFLINE_PDF_CSP = [...OFFLINE_DIRECTIVES, "object-src 'self'"].join('; ');

module.exports = {
  ENV, NETWORK_EXEMPT, OFFLINE_CSP, OFFLINE_PDF_CSP,
  install, offline, parseOffline, isLoopbackIp, lookupAllowed, stripAgentEnv,
  monitorsAllowed: () => state.allowMonitors,
};
