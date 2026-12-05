'use strict';
// Shared polling helper for tests: resolves with the first truthy value of fn(), throws on timeout.
// Prefer this to a fixed sleep; a sleep is either too short (flake) or too long (slow).
async function until(fn, { timeout = 5000, interval = 10, message = 'condition not met' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeout} ms: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
module.exports = { until };
