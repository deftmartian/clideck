const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_HELD, hold } = require('../lib/hold.cjs');

test('held notifications are capped, dropping the oldest first', () => {
  const set = new Set();
  const items = Array.from({ length: MAX_HELD + 10 }, (_, i) => ({ i }));
  for (const item of items) hold(set, item);
  assert.equal(set.size, MAX_HELD);
  assert.ok(!set.has(items[0]) && set.has(items.at(-1)));
});
