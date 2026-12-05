// Electron may collect a notification nobody references before its click fires, so main.cjs holds each one until it
// reports click, close or failure. `close` is not guaranteed, so the set is capped: the oldest entry goes first.
const MAX_HELD = 50;
function hold(set, item, max = MAX_HELD) {
  set.add(item);
  while (set.size > max) set.delete(set.values().next().value);
  return item;
}
module.exports = { MAX_HELD, hold };
