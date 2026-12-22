// IT — the main channel's timers, on a fake clock. A refusal answers the subscribe, so the 2 s "no answer" probe
// must not run inside a longer back-off (it would resubscribe at once and then recycle the socket); a retry that
// is still waiting when a sync completes must not fire and reset the terminal again.
import assert from 'node:assert/strict';
let now = 0, nextId = 1; const timers = new Map();
globalThis.setTimeout = (fn, ms = 0) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
const advance = (ms) => {
  const end = now + ms;
  for (;;) {
    const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    timers.delete(due[0]); now = due[1].at; due[1].fn();
  }
  now = end;
};
globalThis.document = { visibilityState: 'visible', addEventListener() {} };
const { configureTerminalStream, handleTerminalFrame, subscribeTerminal } = await import('../public/js/terminal-stream.js');

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const sent = [];
let reconnects = 0;
const session = { id: 'A', live: true, outputBuf: '' };
const store = { connected: true, activeId: 'A', active: () => session, applyEvent() {}, on() {} };
const term = { cols: 80, rows: 24, write: (_, callback) => callback?.() };
configureTerminalStream({ store, term, send: (m) => sent.push(m), write: (id, data, replay, parsed) => parsed?.(), reconnect: () => { reconnects++; } });
const subscribes = () => sent.filter((m) => m.type === 'session.subscribe').length;
const refuse = () => handleTerminalFrame({ type: 'session.resyncRequired', id: 'A', reason: 'snapshot-sequence-mismatch' });

subscribeTerminal();
// each refusal answers the latest subscribe; the wait doubles: 0, 250, 500, 1000, 2000, 4000 ms
const runUntilSubscribe = () => { const n = subscribes(); for (let i = 0; i < 100 && subscribes() === n; i++) advance(100); };
for (let i = 0; i < 7; i++) { refuse(); runUntilSubscribe(); }   // the engine answers each subscribe at once
const before = subscribes();
refuse();
advance(7900);
ok(subscribes() === before, 'a refusal backs off past the probe interval without a subscribe from the probe');
ok(reconnects === 0, 'and the socket is never recycled while the engine keeps answering');
advance(200);
ok(subscribes() === before + 1, 'the retry goes out once the back-off has run');

// ── a completed sync cancels a retry that is still waiting ──
sent.length = 0; subscribeTerminal();
refuse(); refuse(); refuse();                   // the second and third wait
const waiting = subscribes();
handleTerminalFrame({ type: 'session.sync', id: 'A', streamId: 9, generation: 'g', mode: 'snapshot', targetSeq: 0 });
advance(9000);
ok(subscribes() === waiting, 'the waiting retry does not fire after the sync');

console.log(`\n${pass}/${pass} resync timer checks passed`);
process.exit();
