const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../../src/fork/lock-owner');
const desktop = require('../../desktop/lib/lock-owner.cjs');

// The desktop launcher carries its own copy of the lock-owner check; both must reach the same verdicts.
test('desktop and engine lock-owner checks agree', () => {
  assert.equal(desktop.TOLERANCE_MS, engine.TOLERANCE_MS);
  const lock = { pid: 7, startedAt: '2026-01-01T00:00:00.000Z' };
  for (const started of ['2026-06-01T00:00:00.000Z', '2025-12-31T23:59:59.000Z', '2026-01-01T00:00:02.000Z', null]) {
    const at = () => (started === null ? null : Date.parse(started));
    assert.equal(desktop.lockOwnerReplaced(lock, at), engine.lockOwnerReplaced(lock, at), String(started));
  }
  assert.equal(desktop.lockOwnerReplaced({ pid: 7 }, () => 1e15), false);
  assert.equal(desktop.processStartMs(process.pid) === null, engine.processStartMs(process.pid) === null);
  assert.ok(Math.abs(desktop.processStartMs(process.pid) - engine.processStartMs(process.pid)) < 1000);
  const identity = { bootId: 'b', startTicks: 5 };
  const stamped = { ...lock, ...identity };
  for (const now of [identity, { ...identity, startTicks: 6 }, { ...identity, bootId: 'c' }, null]) {
    assert.equal(desktop.lockOwnerReplaced(stamped, () => 1e15, () => now), engine.lockOwnerReplaced(stamped, () => 1e15, () => now));
  }
  assert.deepEqual(desktop.processIdentity(process.pid), engine.processIdentity(process.pid));
});
