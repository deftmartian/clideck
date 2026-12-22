// IT — the main terminal channel when the engine refuses a subscribe, and a dormant session's history.
// A refusal that will not change (session-missing, invalid-size) must stop the channel until the session next
// updates; any other resync request backs off instead of asking again at once; a hidden-then-visible page does not
// refetch (and reset) a dormant session's history that the terminal already shows.
import assert from 'node:assert/strict';
const docListeners = {};
globalThis.document = { visibilityState: 'visible', addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); } };
const { configureTerminalStream, handleTerminalFrame, subscribeTerminal, resumeTerminal, suspendTerminal, disconnectTerminalStream } = await import('../public/js/terminal-stream.js');

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sent = [];
const session = { id: 'A', live: true, outputBuf: '' };
const listeners = {};
const store = { connected: true, activeId: 'A', active: () => session, applyEvent: () => {}, on: (event, fn) => { (listeners[event] ||= []).push(fn); } };
const term = { cols: 80, rows: 24, write: (_, callback) => callback?.() };
configureTerminalStream({ store, term, send: (m) => sent.push(m), write: (id, data, replay, parsed) => parsed?.() });
const subscribes = () => sent.filter((m) => m.type === 'session.subscribe').length;

// ── a permanent refusal does not loop ──
subscribeTerminal();
ok(subscribes() === 1, 'the first subscribe goes out');
for (let i = 0; i < 50; i++) handleTerminalFrame({ type: 'session.resyncRequired', id: 'A', reason: i % 2 ? 'session-missing' : 'invalid-size' });
await sleep(20);
ok(subscribes() === 1, '50 permanent refusals cause no further subscribe');
for (const fn of listeners['session:update'] || []) fn('B');
await sleep(20);
ok(subscribes() === 1, 'another session\'s update does not retry it');
for (const fn of listeners['session:update'] || []) fn('A');
await sleep(20);
ok(subscribes() === 2, 'the refused session\'s next update retries once');

// ── other reasons back off ──
sent.length = 0;
handleTerminalFrame({ type: 'session.sync', id: 'A', streamId: 1, generation: 'g', mode: 'current', targetSeq: 1 });   // a completed sync resets the streak
for (let i = 0; i < 40; i++) handleTerminalFrame({ type: 'session.resyncRequired', id: 'A', reason: 'overflow' });
await sleep(30);
ok(subscribes() === 1, 'a burst of resync requests sends one subscribe now, the rest wait');
await sleep(300);
ok(subscribes() <= 3, 'and later ones are spaced out rather than one per request');

// ── a completed sync ends the backoff; a switch cancels a pending retry ──
sent.length = 0;
handleTerminalFrame({ type: 'session.sync', id: 'A', streamId: 2, generation: 'g', mode: 'current', targetSeq: 2 });
handleTerminalFrame({ type: 'session.resyncRequired', id: 'A', reason: 'overflow' });
ok(subscribes() === 1, 'after a completed sync the next resync request goes out at once');
handleTerminalFrame({ type: 'session.resyncRequired', id: 'A', reason: 'overflow' });   // now waiting
const before = subscribes();
session.id = 'B'; store.activeId = 'B';
subscribeTerminal();                                     // the user switched session: a fresh subscribe
const afterSwitch = subscribes();
ok(afterSwitch === before + 1, 'switching subscribes the new session once');
await sleep(600);
ok(subscribes() === afterSwitch, 'and the retry that was waiting for the old session never fires');
session.id = 'A'; store.activeId = 'A';

// ── a dormant session's history is fetched once, not on every refocus ──
sent.length = 0;
disconnectTerminalStream();
session.live = false; session.historyRetention = null;
subscribeTerminal();
await sleep(5);
const first = sent.filter((m) => m.type === 'session.history.get');
ok(first.length === 1, 'a dormant session asks for its history');
handleTerminalFrame({ type: 'session.history', id: 'A', requestId: first[0].requestId, data: 'old output' });
suspendTerminal();
sent.length = 0;
resumeTerminal();
await sleep(5);
ok(!sent.some((m) => m.type === 'session.history.get'), 'becoming visible again does not refetch the history it already shows');
session.historyRetention = { state: 'truncated', limit: 1, bytes: 2, message: 'm' };
resumeTerminal();
await sleep(5);
ok(sent.some((m) => m.type === 'session.history.get'), 'a changed retention notice does');

console.log(`\n${pass}/${pass} main channel checks passed`);
process.exit();
