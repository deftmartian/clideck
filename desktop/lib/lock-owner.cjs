'use strict';

// Desktop copy of src/fork/lock-owner.js (the packaged app cannot reach the engine's src/ from here).
// test/fork/lock-owner-parity.test.js keeps the two in step. A server.lock whose pid was reused by another
// process is not held by a running engine: a live pid that started after the lock was written is not its owner.

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const CLOCK_TICKS_PER_SECOND = 100;
const TOLERANCE_MS = 5000;

function linuxStartMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[19]);
    const boot = /^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
    if (!Number.isFinite(ticks) || !boot) return null;
    return Number(boot[1]) * 1000 + Math.round(ticks * 1000 / CLOCK_TICKS_PER_SECOND);
  } catch { return null; }
}

function psStartMs(pid) {
  try {
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000,
      env: { ...process.env, LC_ALL: 'C' } });
    const value = Date.parse(String(result.stdout || '').trim());
    return Number.isFinite(value) ? value : null;
  } catch { return null; }
}

// The owner's raw start ticks and the boot id. Neither moves when the wall clock is stepped, unlike `btime`.
function processIdentity(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid < 1) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return Number.isFinite(startTicks) && bootId ? { bootId, startTicks } : null;
  } catch {
    return null;
  }
}

function processStartMs(pid) {
  if (!Number.isInteger(pid) || pid < 1) return null;
  return process.platform === 'linux' ? linuxStartMs(pid) : process.platform === 'win32' ? null : psStartMs(pid);
}

function lockOwnerReplaced(lock, startMs = processStartMs, identity = processIdentity) {
  // A lock that recorded the owner's ticks and boot id is compared on those: a clock step cannot fool them.
  if (lock?.bootId && Number.isFinite(lock.startTicks)) {
    const now = identity(Number(lock.pid));
    if (now) return now.bootId !== lock.bootId || now.startTicks !== lock.startTicks;
  }
  // Older locks, and platforms without /proc: compare wall-clock start times.
  const written = Date.parse(lock?.startedAt);
  if (!Number.isFinite(written)) return false;
  const started = startMs(Number(lock.pid));
  return started !== null && started > written + TOLERANCE_MS;
}

module.exports = { TOLERANCE_MS, lockOwnerReplaced, processIdentity, processStartMs };
