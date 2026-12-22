// Fork, transport slots: one socket streams `main` plus side1..side3. Each slot has its own subscription, cursor,
// snapshot and credit; frames for a side slot carry `slot`, and a slot-less client sees exactly the old protocol.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const WebSocket = require('ws');
const {
  APPLICATION_CREDIT_BYTES, BACKLOG_HIGH_WATER, SIDE_CREDIT_BYTES, SLOTS, ACK_STALL_MS, createSessionStream,
} = require('../../src/fork/session-stream');
const { ReplayRing } = require('../../src/fork/replay-ring');
const { FEATURES, PROTOCOL } = require('../../src/fork/transport');
const { HeadlessServer } = require('../../src/server');

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1; this.bufferedAmount = 0; this.messages = [];
    this.withhold = new Set();          // slots whose frames are never acknowledged
    this.acknowledge = null;
  }
  send(raw) {
    const message = JSON.parse(raw);
    this.messages.push(message);
    const slot = message.slot || 'main';
    if (this.acknowledge && !this.withhold.has(slot) && (message.type === 'output' || message.type === 'session.snapshot')) {
      queueMicrotask(() => this.acknowledge({
        id: message.id, streamId: message.streamId, generation: message.generation,
        ...(message.slot ? { slot: message.slot } : {}),
        ...(message.type === 'output' ? { seq: message.endSeq } : { part: message.part }),
      }));
    }
  }
  close(code) { this.closeCode = code; this.readyState = 3; }
  ping() {}
  terminate() { this.readyState = 3; }
}

// The recovery sweep runs on an interval; the fixture mocks it (and the clock) so a test advances it with
// f.sweep() instead of sleeping past the real 100 ms period.
function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const clients = new Set(), sessions = new Map(), resizes = [];
  const stream = createSessionStream({
    clients,
    getSession: id => sessions.get(id),
    snapshot: async id => ({ data: `snapshot:${id}`, atSeq: sessions.get(id).outputSeq, cols: 80, rows: 24 }),
    applyResize: (id, cols, rows) => resizes.push({ id, cols, rows }),
  });
  const add = id => {
    const session = { outputGeneration: `${id}-gen`, outputSeq: 0, replayRing: new ReplayRing(2 * 1024 * 1024) };
    sessions.set(id, session);
    return session;
  };
  const emit = (id, data) => {
    const session = sessions.get(id), start = session.outputSeq;
    session.replayRing.append(data, start); session.outputSeq += data.length;
    stream.deliverOutput(id);
  };
  const socket = () => { const ws = new FakeSocket(); ws.acknowledge = m => stream.acknowledge(ws, m); stream.register(ws); return ws; };
  stream.start();
  const sweep = () => t.mock.timers.tick(100);
  return { add, emit, resizes, sessions, socket, stream, sweep };
}
const of = (ws, type, slot) => ws.messages.filter(m => m.type === type && (slot === undefined || (m.slot || 'main') === slot));
const { until: waitFor } = require('../../test-support/wait');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('the slot set and credits are bounded and advertised', () => {
  assert.deepEqual(SLOTS, ['main', 'side1', 'side2', 'side3']);
  assert.equal(APPLICATION_CREDIT_BYTES, 128 * 1024);
  assert.equal(SIDE_CREDIT_BYTES, 64 * 1024);
  assert.equal(PROTOCOL, 'fork-v6', 'slots need no new protocol: older clients stay compatible');
  assert.deepEqual(FEATURES, ['slots']);
});

test('slots are isolated: output for one slot never lands in another, and main frames carry no slot', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell1'); f.add('shell2');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell1', slot: 'side1', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell2', slot: 'side2', replay: 'snapshot' });
  await tick();
  ws.messages.length = 0;
  f.emit('agent', 'A'); f.emit('shell1', 'B'); f.emit('shell2', 'C');
  await tick();
  assert.deepEqual(of(ws, 'output', 'main').map(m => [m.id, m.data]), [['agent', 'A']]);
  assert.deepEqual(of(ws, 'output', 'side1').map(m => [m.id, m.data]), [['shell1', 'B']]);
  assert.deepEqual(of(ws, 'output', 'side2').map(m => [m.id, m.data]), [['shell2', 'C']]);
  assert.ok(of(ws, 'output', 'main').every(m => !('slot' in m)), 'main frames are the old shape');
  assert.notEqual(f.stream._slotState(ws, 'side1').streamId, f.stream._stateFor(ws).streamId, 'each slot has its own stream');
});

test('a stalled side slot stops at its own credit and never stalls main', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  await tick();
  ws.withhold.add('side1');
  ws.messages.length = 0;
  const big = 'x'.repeat(SIDE_CREDIT_BYTES * 3);
  f.emit('shell', big);
  await tick();
  const sideBytes = of(ws, 'output', 'side1').reduce((n, m) => n + Buffer.byteLength(m.data), 0);
  assert.equal(sideBytes, SIDE_CREDIT_BYTES, 'side credit is 64 KiB');
  assert.equal(f.stream._slotState(ws, 'side1').inFlightBytes, SIDE_CREDIT_BYTES);
  const mainData = 'y'.repeat(APPLICATION_CREDIT_BYTES * 2);
  f.emit('agent', mainData);
  for (let i = 0; i < 20; i++) await tick();
  const mainBytes = of(ws, 'output', 'main').reduce((n, m) => n + Buffer.byteLength(m.data), 0);
  assert.equal(mainBytes, mainData.length, 'main keeps streaming past its own credit while side1 is stalled');
  // The stall is detected per slot: only side1 is asked to resubscribe.
  const sideState = f.stream._slotState(ws, 'side1');
  sideState.lastAckAt = Date.now() - ACK_STALL_MS - 1;
  sideState.inFlight[0].sentAt = sideState.lastAckAt;
  f.sweep();
  assert.deepEqual(of(ws, 'session.resyncRequired').map(m => [m.slot || 'main', m.reason]), [['side1', 'ack-stall']]);
});

test('acknowledgements route by slot', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const ws = f.socket();
  ws.acknowledge = null;              // acknowledge by hand
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  const side = f.stream._slotState(ws, 'side1');
  const snap = of(ws, 'session.snapshot', 'side1')[0];
  assert.equal(f.stream.acknowledge(ws, { id: 'shell', streamId: snap.streamId, generation: snap.generation, part: 0 }), false,
    'a slot-less ack is main\'s and cannot release a side slot');
  assert.equal(side.phase, 'snapshotting');
  assert.equal(f.stream.acknowledge(ws, { slot: 'side1', id: 'shell', streamId: snap.streamId, generation: snap.generation, part: 0 }), true);
  assert.equal(side.phase, 'streaming');
  assert.equal(f.stream._stateFor(ws).phase, 'snapshotting', 'main is untouched');
});

test('invalid and conflicting slots are refused; main takes a session back from a side slot', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const ws = f.socket();
  assert.equal(await f.stream.subscribe(ws, { id: 'shell', slot: 'side9', replay: 'snapshot' }), false);
  assert.deepEqual(of(ws, 'session.resyncRequired').at(-1), { type: 'session.resyncRequired', id: 'shell', reason: 'invalid-slot', slot: 'side9' });
  assert.equal(ws._clideckSlots?.has('side9') || false, false, 'no state for an unknown slot');
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  assert.equal(await f.stream.subscribe(ws, { id: 'agent', slot: 'side1', replay: 'snapshot' }), false);
  assert.equal(of(ws, 'session.resyncRequired').at(-1).reason, 'slot-conflict');
  assert.equal(f.stream._stateFor(ws).sessionId, 'agent', 'main keeps it');
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', replay: 'snapshot' });
  assert.equal(f.stream._stateFor(ws).sessionId, 'shell');
  assert.equal(f.stream._slotState(ws, 'side1'), null, 'the side slot was released');
  assert.deepEqual(of(ws, 'session.resyncRequired').at(-1), { type: 'session.resyncRequired', id: 'shell', reason: 'slot-conflict', slot: 'side1' });
});

test('slots are cleaned up on unsubscribe, session removal and socket close', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('s1'); f.add('s2'); f.add('s3');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot', claimResize: true, cols: 100, rows: 30 });
  await f.stream.subscribe(ws, { id: 's1', slot: 'side1', replay: 'snapshot', claimResize: true, cols: 60, rows: 20 });
  await f.stream.subscribe(ws, { id: 's2', slot: 'side2', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 's3', slot: 'side3', replay: 'snapshot' });
  assert.equal(ws._clideckSlots.size, 3);
  assert.equal(f.stream._resizeOwner('s1'), ws);
  assert.equal(f.stream.unsubscribe(ws, 'wrong', 'side1'), false, 'a named slot must match its session');
  assert.equal(f.stream.unsubscribe(ws, 's1', 'side1'), true);
  assert.equal(ws._clideckSlots.has('side1'), false);
  assert.equal(f.stream._resizeOwner('s1'), undefined, 'its resize ownership goes with it');
  assert.equal(f.stream._stateFor(ws).sessionId, 'agent', 'main untouched');
  f.stream.clearSession('s2');
  assert.equal(ws._clideckSlots.has('side2'), false, 'a removed session releases its slot');
  f.stream.unregister(ws);
  assert.equal(ws._clideckSlots, undefined);
  assert.equal(ws._clideckStream, undefined);
  ws.messages.length = 0;
  f.emit('s3', 'late');
  assert.equal(ws.messages.length, 0, 'nothing reaches a closed socket');
});

test('socket backpressure asks every subscribed slot to resubscribe', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  await tick();
  ws.messages.length = 0;
  ws.bufferedAmount = BACKLOG_HIGH_WATER + 1;
  f.emit('shell', 'x');
  assert.equal(of(ws, 'output').length, 0);
  ws.bufferedAmount = 0;
  f.sweep();
  assert.deepEqual(of(ws, 'session.resyncRequired').map(m => [m.slot || 'main', m.reason]).sort(), [['main', 'backpressure'], ['side1', 'backpressure']]);
});

test('a resubscribe with a cursor resumes one slot by delta, leaving the others alone', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); const shell = f.add('shell');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  await tick();
  f.emit('shell', 'before');
  await tick();
  const cursor = { generation: shell.outputGeneration, seq: shell.outputSeq };
  f.emit('shell', 'missed');
  ws.messages.length = 0;
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', strategy: 'auto', cursor });
  await tick();
  assert.equal(of(ws, 'session.sync', 'side1').at(-1).mode, 'delta');
  assert.deepEqual(of(ws, 'output', 'side1').map(m => [m.data, m.replay]), [['missed', true]]);
  assert.equal(of(ws, 'session.sync', 'main').length, 0, 'main was not resynchronized');
});

test('a subscriber that could not measure its pane claims the size with its first real resize', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const one = f.socket(), two = f.socket();
  await f.stream.subscribe(one, { id: 'shell', slot: 'side1', replay: 'snapshot', claimResize: false, cols: 120, rows: 34 });
  assert.deepEqual(f.resizes, [], 'an unmeasured subscribe resizes nothing');
  assert.equal(f.stream.resize(one, { id: 'shell', cols: 70, rows: 22 }), true, 'unowned: the first real size claims it');
  assert.equal(f.stream._resizeOwner('shell'), one);
  await f.stream.subscribe(two, { id: 'shell', replay: 'snapshot', claimResize: false, cols: 80, rows: 24 });
  assert.equal(f.stream.resize(two, { id: 'shell', cols: 90, rows: 30 }), false, 'owned by another client: refused as before');
  assert.equal(f.stream.resize(one, { id: 'shell', cols: 10, rows: 2 }), false);
  assert.equal(f.stream.resize(two, { id: 'agent', cols: 90, rows: 30 }), false, 'never for a session this socket does not stream');
  assert.deepEqual(f.resizes, [{ id: 'shell', cols: 70, rows: 22 }]);
});

test('the engine advertises slots in sessions.inventory and an old slot-less client works unchanged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-slots-'));
  const server = new HeadlessServer({ port: 0, dataDir: dir, cwd: dir, autoSaveMs: 0, requireProtocol: true });
  t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });
  const fixtureScript = "process.stdin.resume();process.stdout.write('READY\\r\\n');process.stdin.on('data',d=>process.stdout.write(d))";
  const start = name => server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixtureScript] }) }, cwd: dir, name, cols: 80, rows: 24, port: server.port }, true);
  const agent = start('Agent'), shell = start('Shell');
  const { httpUrl } = await server.listen();
  const open = () => new Promise((resolve, reject) => {
    const socket = new WebSocket(httpUrl.replace(/^http/, 'ws') + '/?protocol=' + PROTOCOL, { origin: httpUrl });
    const frames = [];
    socket.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      frames.push(m);
      // A client acknowledges what it parsed, per slot.
      if (m.type === 'session.snapshot' || (m.type === 'output' && m.streamId !== undefined)) {
        socket.send(JSON.stringify({ type: 'session.ack', id: m.id, streamId: m.streamId, generation: m.generation,
          ...(m.slot ? { slot: m.slot } : {}), ...(m.type === 'output' ? { seq: m.endSeq } : { part: m.part }) }));
      }
    });
    socket.on('open', () => resolve({ socket, frames }));
    socket.on('error', reject);
  });
  const until = async (frames, fn, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const hit = frames.find(fn); if (hit) return hit; await new Promise(r => setTimeout(r, 20)); }
    throw new Error('timed out');
  };
  const { socket, frames } = await open();
  t.after(() => socket.close());
  const inventory = await until(frames, m => m.type === 'sessions.inventory');
  assert.deepEqual(inventory.features, ['slots']);
  assert.ok(inventory.ids.includes(agent.id) && inventory.ids.includes(shell.id));

  // The old client: slot-less subscribe, ack and unsubscribe, exactly as before.
  socket.send(JSON.stringify({ type: 'session.subscribe', id: agent.id, strategy: 'snapshot', claimResize: true, cols: 80, rows: 24 }));
  await until(frames, m => m.type === 'session.sync' && m.id === agent.id);
  // A new client's side slot on the same socket.
  socket.send(JSON.stringify({ type: 'session.subscribe', id: shell.id, slot: 'side1', strategy: 'snapshot', claimResize: true, cols: 60, rows: 20 }));
  await until(frames, m => m.type === 'session.sync' && m.id === shell.id && m.slot === 'side1');
  socket.send(JSON.stringify({ type: 'input', sessionId: shell.id, data: 'side-echo' }));
  const echoed = await until(frames, m => m.type === 'output' && typeof m.data === 'string' && m.data.includes('side-echo'));
  assert.equal(echoed.slot, 'side1');
  assert.equal(echoed.id, shell.id);
  assert.equal(shell.cols, 60, 'the side slot sized its own PTY');
  assert.equal(agent.cols, 80);
  assert.ok(frames.filter(m => m.id === agent.id && ['output', 'session.sync', 'session.snapshot', 'session.sync'].includes(m.type)).every(m => !('slot' in m)),
    'main frames never carry slot');
  socket.send(JSON.stringify({ type: 'session.unsubscribe', id: 'anything' }));
  const live = [...server.forkTransport.clients][0];
  await waitFor(() => server.forkTransport.stream._stateFor(live).sessionId === null, { message: 'main released' });
  assert.equal(server.forkTransport.stream._stateFor(live).sessionId, null, 'a slot-less unsubscribe still releases main');
  assert.equal(server.forkTransport.stream._slotState(live, 'side1').sessionId, shell.id, 'and leaves side slots alone');
});

test('backpressure does not re-mark a slot already waiting for its client to resubscribe', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('agent'); f.add('shell');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'agent', replay: 'snapshot' });
  await f.stream.subscribe(ws, { id: 'shell', slot: 'side1', replay: 'snapshot' });
  await tick();
  f.stream._slotState(ws, 'side1').phase = 'awaiting-resubscribe';
  ws.messages.length = 0;
  ws.bufferedAmount = BACKLOG_HIGH_WATER + 1;
  f.emit('agent', 'x');
  assert.equal(f.stream._slotState(ws, 'side1').phase, 'awaiting-resubscribe');
  ws.bufferedAmount = 0;
  f.sweep();
  assert.deepEqual(of(ws, 'session.resyncRequired').map(m => [m.slot || 'main', m.reason]), [['main', 'backpressure']]);
});

test('backpressure on one slot while another is mid-snapshot resynchronizes both, and the snapshot resumes cleanly', async t => {
  const f = fixture(t); t.after(() => f.stream.stop());
  f.add('shell1'); const big = f.add('shell2');
  const ws = f.socket();
  await f.stream.subscribe(ws, { id: 'shell1', slot: 'side1', replay: 'snapshot' });
  await tick();
  // side2's client has not acknowledged its snapshot yet: the slot is mid-snapshot.
  ws.withhold.add('side2');
  const text = 'z'.repeat(SIDE_CREDIT_BYTES * 2);
  big.replayRing.append(text, 0); big.outputSeq = text.length;
  await f.stream.subscribe(ws, { id: 'shell2', slot: 'side2', replay: 'snapshot' });
  assert.equal(f.stream._slotState(ws, 'side2').phase, 'snapshotting');
  ws.messages.length = 0;
  ws.bufferedAmount = BACKLOG_HIGH_WATER + 1;
  f.emit('shell1', 'x');
  assert.equal(of(ws, 'output').length, 0, 'nothing is sent into a full socket');
  assert.equal(f.stream._slotState(ws, 'side2').phase, 'network-backpressured', 'the mid-snapshot slot is marked too');
  ws.bufferedAmount = 0;
  f.sweep();
  assert.deepEqual(of(ws, 'session.resyncRequired').map(m => [m.slot, m.reason]).sort(), [['side1', 'backpressure'], ['side2', 'backpressure']]);
  const stale = { slot: 'side2', id: 'shell2', streamId: f.stream._slotState(ws, 'side2').streamId, generation: big.outputGeneration, part: 0 };
  assert.equal(f.stream.acknowledge(ws, stale), false, 'a late ack for the abandoned snapshot changes nothing');
  ws.withhold.delete('side2');
  await f.stream.subscribe(ws, { id: 'shell2', slot: 'side2', replay: 'snapshot' });
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(f.stream._slotState(ws, 'side2').phase, 'streaming', 'the resubscribed slot completes its snapshot');
  assert.equal(f.stream._slotState(ws, 'side1').phase, 'awaiting-resubscribe', 'the other slot waits for its own resubscribe');
});
