// IT — browser side of the transport slots (terminal-slots.js behind terminal-stream.js). Side slots exist only
// on an engine that advertises them; frames route by slot so a side terminal never paints into the selected one
// (or the reverse); each slot fits its own pane before it claims a size, and claims nothing when it cannot measure;
// after a reconnect a slot resumes from its own cursor.
import assert from 'node:assert/strict';
const docListeners = {};
globalThis.document = { visibilityState: 'visible', addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); } };
const { configureTerminalStream, handleTerminalFrame, resumeTerminal, disconnectTerminalStream, subscribeTerminal } = await import('../public/js/terminal-stream.js');
const slots = await import('../public/js/terminal-slots.js');
let pass = 0;
const ok = (cond, name) => { assert.ok(cond, name); pass++; console.log('  ok   ' + name); };

const sent = [], mainWrites = [];
const session = { id: 'AGENT', live: true, outputBuf: '' };
const store = { connected: true, activeId: 'AGENT', active: () => session, applyEvent: (event) => mainWrites.push(event) };
const term = { cols: 80, rows: 24, write: (_, callback) => callback?.() };
let mainMeasurable = true;
configureTerminalStream({ store, term, send: (m) => sent.push(m), fit: () => mainMeasurable, write: (id, data, replay, parsed) => mainWrites.push({ type: 'output', sessionId: id, data, replay, parsed }) });

const sink = (size, measurable = true) => {
  const sinkState = { writes: [], resets: 0, closed: null, pendingParsed: [] };
  return Object.assign(sinkState, {
    write: (data, replay, parsed) => { sinkState.writes.push([data, replay]); sinkState.pendingParsed.push(parsed); },
    reset: () => { sinkState.resets++; },
    fit: () => measurable,
    size: () => size,
    closed: (reason) => { sinkState.closed = reason; },
  });
};

// ── an engine without the capability: refused, nothing sent ──
resumeTerminal({ type: 'sessions.inventory', ids: ['AGENT'] });
const before = sent.length;
ok(slots.subscribe('SHELL', 'side1', sink({ cols: 60, rows: 20 })) === null, 'without "slots" in the inventory, subscribe refuses');
ok(!sent.slice(before).some((m) => m.slot), 'and sends nothing an old engine would mistake for the main stream');

// ── onSlotsReady fires when inventory enables slots (and immediately if already ready) ──
let readyCalls = 0;
const offReady = slots.onSlotsReady(() => { readyCalls++; });
ok(readyCalls === 0, 'onSlotsReady does not fire before slots are supported');
resumeTerminal({ type: 'sessions.inventory', ids: ['AGENT', 'SHELL'], features: ['slots'] });
ok(slots.slotsSupported(), 'the inventory feature enables slots');
ok(readyCalls === 1, 'onSlotsReady fires when inventory flips slots from unsupported to supported');
let immediateReady = 0;
const offImm = slots.onSlotsReady(() => { immediateReady++; });
ok(immediateReady === 1, 'onSlotsReady invokes immediately when slots are already supported');
offReady(); offImm();
const side = sink({ cols: 61, rows: 19 });
const handle = slots.subscribe('SHELL', 'side1', side);
const sub = sent.at(-1);
ok(handle && sub.type === 'session.subscribe' && sub.slot === 'side1' && sub.id === 'SHELL', 'a side subscribe names its slot');
ok(sub.claimResize === true && sub.cols === 61 && sub.rows === 19, 'a side slot fits and claims its own pane size');
ok(slots.subscribe('SHELL', 'side2', sink({ cols: 60, rows: 20 })) === null, 'one session per slot');
ok(slots.subscribe('OTHER', 'side1', sink({ cols: 60, rows: 20 })) === null, 'one session per slot name');
ok(slots.subscribe('OTHER', 'side7', sink({ cols: 60, rows: 20 })) === null, 'unknown slots are refused');

// ── routing ──
handleTerminalFrame({ type: 'session.sync', id: 'SHELL', slot: 'side1', streamId: 9, generation: 'g', mode: 'snapshot', targetSeq: 4 });
handleTerminalFrame({ type: 'session.snapshot', id: 'SHELL', slot: 'side1', streamId: 9, generation: 'g', atSeq: 4, part: 0, parts: 1, data: 'snap' });
ok(side.resets === 1 && side.writes.length === 1 && side.writes[0][0] === 'snap', 'a side frame reaches its own sink');
ok(mainWrites.length === 0, 'and never the selected terminal');
const beforeAck = sent.length;
side.pendingParsed.shift()();
ok(sent.length === beforeAck + 1 && sent.at(-1).type === 'session.ack' && sent.at(-1).slot === 'side1' && sent.at(-1).part === 0, 'the ack follows parsing and names the slot');
// The main stream at the same time:
subscribeTerminal();
handleTerminalFrame({ type: 'session.sync', id: 'AGENT', streamId: 1, generation: 'm', mode: 'current', targetSeq: 0 });
handleTerminalFrame({ type: 'output', id: 'AGENT', streamId: 1, generation: 'm', startSeq: 0, endSeq: 4, data: 'main' });
ok(mainWrites.length === 1 && mainWrites[0].data === 'main' && side.writes.length === 1, 'a main frame never reaches a side sink');
handleTerminalFrame({ type: 'output', id: 'SHELL', slot: 'side1', streamId: 9, generation: 'g', startSeq: 4, endSeq: 8, data: 'live' });
ok(side.writes.length === 2 && mainWrites.length === 1, 'live side output stays in its slot');
side.pendingParsed.shift()();
ok(sent.at(-1).slot === 'side1' && sent.at(-1).seq === 8, 'live acks carry the slot');
ok(handleTerminalFrame({ type: 'output', id: 'GONE', slot: 'side3', streamId: 1, generation: 'x', startSeq: 0, endSeq: 1, data: 'z' }) === true
  && mainWrites.length === 1, 'a frame for a slot this browser does not hold is consumed, not painted');

// ── reconnect: the slot resumes from its own cursor ──
disconnectTerminalStream();
sent.length = 0;
resumeTerminal({ type: 'sessions.inventory', ids: ['AGENT', 'SHELL'], features: ['slots'] });
const resumed = sent.find((m) => m.type === 'session.subscribe' && m.slot === 'side1');
ok(resumed && resumed.strategy === 'auto' && resumed.cursor && resumed.cursor.generation === 'g' && resumed.cursor.seq === 8, 'after a reconnect the side slot resubscribes with its cursor');
handleTerminalFrame({ type: 'output', id: 'SHELL', slot: 'side1', streamId: 9, generation: 'g', startSeq: 8, endSeq: 9, data: 'stale' });
ok(side.writes.length === 2, 'a stale stream frame from before the reconnect is ignored');

// ── page hidden: the slot unsubscribes and comes back ──
document.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((fn) => fn());
ok(sent.at(-1).type === 'session.unsubscribe' && sent.at(-1).slot === 'side1', 'a hidden page releases its side slots');
document.visibilityState = 'visible'; docListeners.visibilitychange.forEach((fn) => fn());
ok(sent.at(-1).type === 'session.subscribe' && sent.at(-1).slot === 'side1', 'and resubscribes them when shown');

// ── suspend with unparsed bytes invalidates the side slot cursor ──
handleTerminalFrame({ type: 'session.sync', id: 'SHELL', slot: 'side1', streamId: 11, generation: 'g2', mode: 'current', targetSeq: 20 });
handleTerminalFrame({ type: 'output', id: 'SHELL', slot: 'side1', streamId: 11, generation: 'g2', startSeq: 20, endSeq: 25, data: 'pending' });
document.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((fn) => fn());
document.visibilityState = 'visible'; docListeners.visibilitychange.forEach((fn) => fn());
ok(sent.at(-1).type === 'session.subscribe' && sent.at(-1).slot === 'side1' && sent.at(-1).cursor === undefined, 'suspend with pendingWrites invalidates side-slot cursor');
side.pendingParsed.length = 0;

// ── a pane that cannot be measured claims nothing ──
const hiddenSink = sink({ cols: 120, rows: 34 }, false);
let forgot = 0, lastSubInfo = null;
hiddenSink.forgetSize = () => { forgot++; };
hiddenSink.onSubscribed = (cols, rows, measured) => { lastSubInfo = { cols, rows, measured }; };
slots.subscribe('HIDDEN', 'side2', hiddenSink);
ok(sent.at(-1).slot === 'side2' && sent.at(-1).claimResize === false, 'an unmeasurable side pane subscribes without claiming its default size');
ok(forgot === 1 && lastSubInfo?.measured === false, 'and forgets the size it last sent, reporting measured=false to onSubscribed');
mainMeasurable = false;
subscribeTerminal();
ok(sent.at(-1).type === 'session.subscribe' && !sent.at(-1).slot && sent.at(-1).claimResize === false, 'nor does a main terminal hidden behind a tab');
mainMeasurable = true;

// ── the engine refuses or drops a slot ──
handleTerminalFrame({ type: 'session.resyncRequired', id: 'HIDDEN', slot: 'side2', reason: 'slot-conflict' });
ok(hiddenSink.closed === 'slot-conflict' && !slots.__slotsForTest().includes('side2'), 'a permanent refusal closes the slot and tells its owner');
handleTerminalFrame({ type: 'session.resyncRequired', id: 'SHELL', slot: 'side1', reason: 'backpressure' });
ok(sent.at(-1).type === 'session.subscribe' && sent.at(-1).slot === 'side1' && sent.at(-1).strategy === 'snapshot', 'a recoverable resync resubscribes the slot alone');
handle.unsubscribe();
ok(sent.at(-1).type === 'session.unsubscribe' && sent.at(-1).id === 'SHELL' && sent.at(-1).slot === 'side1' && !slots.__slotsForTest().length, 'unsubscribe releases the slot');
const late = slots.subscribe('LATE', 'side1', sink({ cols: 60, rows: 20 }));
resumeTerminal({ type: 'sessions.inventory', ids: [] });
ok(late && !slots.__slotsForTest().length && !slots.slotsSupported(), 'reconnecting to an engine without slots drops every side slot');
ok(handleTerminalFrame({ type: 'plugin.event', slot: 'side1', id: 'X' }) === false, 'a non-stream event that happens to carry slot is not swallowed');
mainMeasurable = false;
subscribeTerminal();
ok(sent.at(-1).type === 'session.subscribe' && sent.at(-1).claimResize === true, 'against an engine without slots an unmeasured terminal still claims (an older engine would refuse its later resize)');
mainMeasurable = true;
disconnectTerminalStream();
console.log(`\n${pass}/${pass} terminal slot checks passed`);
process.exit();
