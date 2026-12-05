'use strict';

// Fork: session and engine lifecycle helpers kept out of server.js and session.js so those files stay close
// to upstream. See "Session and engine lifecycle" in LOCAL-MAINTENANCE.md.

const KILL_GRACE_MS = 3000;
const REAP_WAIT_MS = 2000;
const SHUTDOWN_WAIT_MS = 10000;

// node-pty's kill() sends SIGHUP once. A process that ignores it (`trap '' HUP`) would keep the session open
// forever, and shutdown, restart and project delete all wait on that. Escalate to SIGKILL after a grace
// period, then give the kernel a moment to deliver the exit before the session is closed without one.
function armForceKill(session, graceMs = KILL_GRACE_MS, reapMs = REAP_WAIT_MS) {
  if (session.forceKill || session.closed) return;
  const timers = { first: null, second: null };
  session.forceKill = timers;
  timers.first = setTimeout(() => {
    timers.first = null;
    if (session.closed) return;
    try { session.terminal?.kill('SIGKILL'); } catch {}
    timers.second = setTimeout(() => {
      timers.second = null;
      if (!session.closed) session.handleExit(null, 'SIGKILL');
    }, reapMs);
  }, graceMs);
}

function clearForceKill(session) {
  const timers = session.forceKill;
  if (!timers) return;
  clearTimeout(timers.first);
  clearTimeout(timers.second);
  session.forceKill = null;
}

// Wait for `promise`, but never longer than `ms`. Resolves true when it settled in time.
function settleWithin(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([Promise.resolve(promise).then(() => true, () => true), limit])
    .finally(() => clearTimeout(timer));
}

// A listener that throws inside a PTY data callback would take the whole engine (and every session) down
// without a save. Persistence and broadcast failures are logged and the session carries on.
function guardListener(listener, label, log = console.error) {
  return (...args) => {
    try { return listener(...args); } catch (error) { log(`CliDeck ${label} failed: ${error?.message || error}`); }
    return undefined;
  };
}

// Last resort: write what is in memory, then stop. An uncaught exception leaves the process in an unknown
// state, so it exits non-zero; a stray rejection is logged and the engine keeps running.
function installCrashHandlers(server, runtime = process, log = console.error) {
  let crashing = false;
  runtime.on('uncaughtException', (error) => {
    log(`CliDeck engine crashed: ${error?.stack || error}`);
    if (crashing) return;
    crashing = true;
    try { server.persistence.flush(); } catch {}
    try { server.persistence.close(); } catch {}
    try { server.serverLock?.release(); } catch {}
    runtime.exit(1);
  });
  runtime.on('unhandledRejection', (reason) => {
    log(`CliDeck unhandled rejection: ${reason?.stack || reason}`);
  });
}

module.exports = {
  KILL_GRACE_MS,
  REAP_WAIT_MS,
  SHUTDOWN_WAIT_MS,
  armForceKill,
  clearForceKill,
  guardListener,
  installCrashHandlers,
  settleWithin,
};
