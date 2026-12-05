const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  ACK_STALL_MS,
  APPLICATION_CREDIT_BYTES,
  BACKLOG_HIGH_WATER,
  CONTROL_BACKLOG_LIMIT,
  BATCH_MAX_BYTES,
  CONTROL_COMPRESSION_MIN_BYTES,
  createSessionStream,
  shouldCompressFrame,
} = require('../../src/fork/session-stream');
const { ReplayRing } = require('../../src/fork/replay-ring');

class FakeSocket extends EventEmitter {
  constructor({ autoAck = true } = {}) {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.messages = [];
    this.rawFrames = [];
    this.closeCode = null;
    this.failNextSend = false;
    this.autoAck = autoAck;
    this.acknowledge = null;
  }
  send(raw) {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('send refused');
    }
    this.rawFrames.push(raw);
    const message = JSON.parse(raw);
    this.messages.push(message);
    if (this.autoAck && this.acknowledge
      && (message.type === 'output' || message.type === 'session.snapshot')) {
      queueMicrotask(() => this.acknowledge({
        type: 'output.ack', id: message.id, streamId: message.streamId,
        generation: message.generation, seq: message.type === 'output' ? message.endSeq : message.atSeq,
        ...(message.slot ? { slot: message.slot } : {}),
        ...(message.type === 'session.snapshot' ? { part: message.part } : {}),
      }));
    }
  }
  close(code) { this.closeCode = code; this.readyState = 3; }
  ping() {}
  terminate() { this.readyState = 3; }
}

// Mocks the recovery interval and the clock: a test advances the sweep with f.sweep() instead of sleeping
// past the real 100 ms period.
function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const clients = new Set();
  const sessions = new Map();
  const captures = new Map();
  const resizes = [];
  function add(id, data = '', generation = `${id}-generation`) {
    const session = {
      outputGeneration: generation,
      outputSeq: data.length,
      replayRing: new ReplayRing(2 * 1024 * 1024),
    };
    if (data) session.replayRing.append(data, 0);
    sessions.set(id, session);
    captures.set(id, async () => ({ data: `snapshot:${id}`, atSeq: session.outputSeq, cols: 80, rows: 24 }));
    return session;
  }
  const stream = createSessionStream({
    clients,
    getSession: id => sessions.get(id),
    snapshot: id => captures.get(id)(),
    applyResize: (id, cols, rows) => resizes.push({ id, cols, rows }),
  });
  const register = stream.register;
  stream.register = ws => {
    ws.acknowledge = message => stream.acknowledge(ws, message);
    register(ws);
  };
  stream.start();
  const sweep = () => t.mock.timers.tick(100);
  return { add, captures, clients, resizes, sessions, stream, sweep };
}

function messages(ws, type) { return ws.messages.filter(message => message.type === type); }

test('different subscriptions receive no cross-session output and same-session subscribers both receive it', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const a = f.add('a');
  const b = f.add('b');
  const one = new FakeSocket();
  const two = new FakeSocket();
  const three = new FakeSocket();
  [one, two, three].forEach(ws => f.stream.register(ws));
  await f.stream.subscribe(one, { id: 'a', replay: 'snapshot' });
  await f.stream.subscribe(two, { id: 'b', replay: 'snapshot' });
  await f.stream.subscribe(three, { id: 'a', replay: 'snapshot' });
  one.messages.length = two.messages.length = three.messages.length = 0;

  a.replayRing.append('A', a.outputSeq); a.outputSeq += 1;
  f.stream.deliverOutput('a');
  b.replayRing.append('B', b.outputSeq); b.outputSeq += 1;
  f.stream.deliverOutput('b');

  assert.deepEqual(messages(one, 'output').map(item => item.data), ['A']);
  assert.deepEqual(messages(two, 'output').map(item => item.data), ['B']);
  assert.deepEqual(messages(three, 'output').map(item => item.data), ['A']);
});

test('only the most recently interacting subscriber owns validated resize', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a');
  const one = new FakeSocket();
  const two = new FakeSocket();
  f.stream.register(one); f.stream.register(two);
  await f.stream.subscribe(one, { id: 'a', replay: 'snapshot', claimResize: true, cols: 100, rows: 30 });
  await f.stream.subscribe(two, { id: 'a', replay: 'snapshot', claimResize: true, cols: 110, rows: 31 });
  assert.equal(f.stream.resize(one, { id: 'a', cols: 120, rows: 32 }), false);
  assert.equal(f.stream.resize(two, { id: 'a', cols: 120, rows: 32 }), true);
  assert.equal(f.stream.resize(two, { id: 'a', cols: 10, rows: 2 }), false);
  f.stream.claimResize(one, 'a');
  assert.equal(f.stream._resizeOwner('a'), one);
  assert.equal(f.stream.resize(one, { id: 'a', cols: 90, rows: 20 }), true);
  assert.deepEqual(f.resizes.map(item => [item.cols, item.rows]), [[100, 30], [110, 31], [120, 32], [90, 20]]);
});

test('invalid replacement subscriptions retain the previous stream and resize ownership', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a'); f.add('b');
  const one = new FakeSocket();
  f.stream.register(one);
  await f.stream.subscribe(one, {
    id: 'a', replay: 'snapshot', claimResize: true, cols: 100, rows: 30,
  });
  one.messages.length = 0;
  assert.equal(await f.stream.subscribe(one, {
    id: 'b', replay: 'snapshot', claimResize: true, cols: 10, rows: 2,
  }), false);
  assert.equal(f.stream._stateFor(one).sessionId, 'a');
  assert.equal(f.stream._resizeOwner('a'), one);
  assert.equal(f.stream._resizeOwner('b'), undefined);
  assert.equal(messages(one, 'session.resyncRequired').at(-1).reason, 'invalid-size');
});

test('resume current, delta, generation changes, and buffer gaps use one recovery state machine', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a', 'abcdef', 'g1');
  const ws = new FakeSocket();
  f.stream.register(ws);

  await f.stream.subscribe(ws, { id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 6 } });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'current');
  assert.equal(messages(ws, 'output').length, 0);
  assert.equal(messages(ws, 'session.snapshot').length, 0);
  ws.messages.length = 0;
  await f.stream.subscribe(ws, { id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 3 } });
  assert.equal(messages(ws, 'output')[0].data, 'def');
  assert.equal(messages(ws, 'session.sync')[0].mode, 'delta');

  ws.messages.length = 0;
  await f.stream.subscribe(ws, { id: 'a', strategy: 'auto', cursor: { generation: 'old', seq: 6 } });
  assert.equal(messages(ws, 'session.snapshot').length, 1);
  assert.equal(messages(ws, 'session.sync')[0].mode, 'snapshot');

  session.replayRing = new ReplayRing(3);
  session.replayRing.append('abcdef', 0);
  ws.messages.length = 0;
  await f.stream.subscribe(ws, { id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 1 } });
  assert.equal(messages(ws, 'session.snapshot').length, 1);
  assert.equal(messages(ws, 'session.sync')[0].reason, 'buffer-gap');
});

test('adaptive synchronization chooses snapshots only when materially cheaper', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const middle = 'm'.repeat(100 * 1024);
  const session = f.add('a', middle, 'g1');
  const ws = new FakeSocket();
  f.stream.register(ws);

  f.captures.set('a', async () => ({ data: 's'.repeat(70 * 1024), atSeq: session.outputSeq, cols: 80, rows: 24 }));
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'snapshot');

  f.captures.set('a', async () => ({ data: 's'.repeat(80 * 1024), atSeq: session.outputSeq, cols: 80, rows: 24 }));
  ws.messages.length = 0;
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'delta');
  assert.equal(messages(ws, 'output').map(message => message.data).join(''), middle);

  const large = 'l'.repeat(300 * 1024);
  session.replayRing = new ReplayRing(2 * 1024 * 1024);
  session.replayRing.append(large, 0);
  session.outputSeq = large.length;
  f.captures.set('a', async () => ({ data: 's'.repeat(310 * 1024), atSeq: session.outputSeq, cols: 80, rows: 24 }));
  ws.messages.length = 0;
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'delta');

  f.captures.set('a', async () => ({ data: 's'.repeat(100 * 1024), atSeq: session.outputSeq, cols: 80, rows: 24 }));
  f.stream._stateFor(ws).consumptionBytesPerMs = null;
  ws.messages.length = 0;
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'snapshot');

  // The sustained-rate estimate is deliberately conservative: a middling
  // per-frame ACK rate must not bless a large delta that will miss the 300 ms
  // recovery budget, while a genuinely fast consumer can retain scrollback.
  f.stream._stateFor(ws).consumptionBytesPerMs = 1.5 * 1024;
  ws.messages.length = 0;
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'snapshot');

  f.captures.set('a', async () => ({
    data: 's'.repeat(180 * 1024), atSeq: session.outputSeq, cols: 80, rows: 24,
  }));
  f.stream._stateFor(ws).consumptionBytesPerMs = 10 * 1024;
  ws.messages.length = 0;
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 },
  });
  assert.equal(messages(ws, 'session.sync').at(-1).mode, 'delta');
});

test('output produced during snapshot capture follows the snapshot exactly once', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a', 'before', 'g1');
  let release;
  f.captures.set('a', () => new Promise(resolve => { release = resolve; }));
  const ws = new FakeSocket();
  f.stream.register(ws);
  const pending = f.stream.subscribe(ws, { id: 'a', strategy: 'snapshot' });
  await Promise.resolve();
  session.replayRing.append('after', session.outputSeq);
  session.outputSeq += 5;
  f.stream.deliverOutput('a');
  release({ data: 'snapshot-before', atSeq: 6, cols: 80, rows: 24 });
  await pending;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(messages(ws, 'session.snapshot').map(message => message.data).join(''), 'snapshot-before');
  assert.deepEqual(messages(ws, 'output').map(message => [message.data, message.replay]), [
    ['after', false],
  ]);
});

test('rapid switching discards a stale snapshot and never overlaps replay with live output', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a'); f.add('b');
  let releaseA;
  f.captures.set('a', () => new Promise(resolve => { releaseA = resolve; }));
  const ws = new FakeSocket();
  f.stream.register(ws);
  const pendingA = f.stream.subscribe(ws, { id: 'a', replay: 'snapshot' });
  await Promise.resolve();
  await f.stream.subscribe(ws, { id: 'b', replay: 'snapshot' });
  releaseA({ data: 'stale-a', atSeq: 0, cols: 80, rows: 24 });
  await pendingA;
  assert.equal(messages(ws, 'session.snapshot').some(item => item.id === 'a'), false);
  assert.equal(messages(ws, 'session.snapshot').filter(item => item.id === 'b').length, 1);
});

test('backpressured clients stop terminal delivery and request resynchronization after drain', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'a', replay: 'snapshot' });
  ws.messages.length = 0;
  ws.bufferedAmount = BACKLOG_HIGH_WATER + 1;
  session.replayRing.append('x', session.outputSeq); session.outputSeq += 1;
  f.stream.deliverOutput('a');
  assert.equal(messages(ws, 'output').length, 0);
  ws.bufferedAmount = 0;
  f.sweep();
  assert.equal(messages(ws, 'session.resyncRequired').at(-1).reason, 'backpressure');
  assert.equal(f.stream._stateFor(ws).phase, 'awaiting-resubscribe');
});

test('failed terminal sends do not advance the client cursor', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'a', replay: 'snapshot' });
  ws.failNextSend = true;
  session.replayRing.append('x', session.outputSeq); session.outputSeq += 1;
  f.stream.deliverOutput('a');
  assert.equal(f.stream._stateFor(ws).sentSeq, 0);
});

test('a recoverable delivery gap replays from the ring without another snapshot', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a', 'abc', 'g1');
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'a', replay: 'snapshot' });
  const state = f.stream._stateFor(ws);
  state.sentSeq = 0;
  ws.messages.length = 0;

  session.replayRing.append('D', session.outputSeq);
  session.outputSeq += 1;
  f.stream.deliverOutput('a');

  assert.deepEqual(messages(ws, 'output').map(message => [message.data, !!message.replay]), [
    ['abc', true],
    ['D', false],
  ]);
  assert.equal(messages(ws, 'session.resyncRequired').length, 0);
  assert.equal(state.sentSeq, 4);
});

test('large terminal output is emitted as UTF-8-safe bounded frames', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'a', replay: 'snapshot' });
  ws.messages.length = 0; ws.rawFrames.length = 0;
  const data = `${'🙂'.repeat(9000)}${'x'.repeat(40000)}`;
  session.replayRing.append(data, session.outputSeq);
  session.outputSeq += data.length;
  f.stream.deliverOutput('a');
  const output = messages(ws, 'output');
  assert.ok(output.length >= 3);
  assert.equal(output.map(item => item.data).join(''), data);
  assert.ok(output.every(item => Buffer.byteLength(item.data) <= BATCH_MAX_BYTES));
  assert.ok(output.every(item => !item.data.startsWith('\ude00') && !item.data.endsWith('\ud83d')));
});

test('withheld acknowledgements stop at application credit while control remains usable', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket({ autoAck: false });
  f.stream.register(ws);
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: session.outputGeneration, seq: 0 },
  });
  ws.messages.length = 0;
  const data = 'x'.repeat(APPLICATION_CREDIT_BYTES * 2);
  session.replayRing.append(data, 0);
  session.outputSeq = data.length;
  f.stream.deliverOutput('a');

  const delivered = messages(ws, 'output').reduce(
    (total, message) => total + Buffer.byteLength(message.data), 0,
  );
  assert.equal(delivered, APPLICATION_CREDIT_BYTES);
  assert.equal(f.stream._stateFor(ws).inFlightBytes, APPLICATION_CREDIT_BYTES);
  assert.equal(f.stream.sendControl(ws, { type: 'control.probe' }), true);
  assert.equal(messages(ws, 'control.probe').length, 1);
});

test('a cumulative acknowledgement resumes pumping and stale stream acknowledgements are ignored', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket({ autoAck: false });
  f.stream.register(ws);
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: session.outputGeneration, seq: 0 },
  });
  const firstStreamId = f.stream._stateFor(ws).streamId;
  ws.messages.length = 0;
  const data = 'x'.repeat(APPLICATION_CREDIT_BYTES * 2);
  session.replayRing.append(data, 0);
  session.outputSeq = data.length;
  f.stream.deliverOutput('a');
  const firstWindow = messages(ws, 'output');
  const last = firstWindow.at(-1);
  assert.equal(f.stream.acknowledge(ws, {
    type: 'output.ack', id: 'a', streamId: firstStreamId,
    generation: session.outputGeneration, seq: last.endSeq,
  }), true);
  assert.ok(messages(ws, 'output').at(-1).endSeq > last.endSeq);

  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: session.outputGeneration, seq: session.outputSeq },
  });
  const state = f.stream._stateFor(ws);
  assert.notEqual(state.streamId, firstStreamId);
  assert.equal(f.stream.acknowledge(ws, {
    type: 'output.ack', id: 'a', streamId: firstStreamId,
    generation: session.outputGeneration, seq: last.endSeq,
  }), false);
  assert.equal(state.ackedSeq, session.outputSeq);
});

test('ring rollover during a stalled client requests exactly one bounded resynchronization', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  session.replayRing = new ReplayRing(64);
  const ws = new FakeSocket({ autoAck: false });
  f.stream.register(ws);
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: session.outputGeneration, seq: 0 },
  });
  ws.messages.length = 0;

  session.replayRing.append('a'.repeat(64), 0);
  session.outputSeq = 64;
  f.stream.deliverOutput('a');
  session.replayRing.append('b'.repeat(65), 64);
  session.outputSeq = 129;
  f.stream.deliverOutput('a');

  assert.equal(messages(ws, 'session.resyncRequired').length, 1);
  assert.equal(messages(ws, 'session.resyncRequired')[0].reason, 'buffer-gap');
  assert.equal(f.stream._stateFor(ws).phase, 'awaiting-resubscribe');
});

test('compression is selective for recovery and large control frames', () => {
  assert.equal(shouldCompressFrame('live', BATCH_MAX_BYTES), false);
  assert.equal(shouldCompressFrame('replay', BATCH_MAX_BYTES), true);
  assert.equal(shouldCompressFrame('snapshot', BATCH_MAX_BYTES), true);
  assert.equal(shouldCompressFrame('control', CONTROL_COMPRESSION_MIN_BYTES - 1), false);
  assert.equal(shouldCompressFrame('control', CONTROL_COMPRESSION_MIN_BYTES), true);
});

test('a control frame on a socket already past high water closes with 1013', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const ws = new FakeSocket();
  f.stream.register(ws);
  ws.bufferedAmount = CONTROL_BACKLOG_LIMIT + 1;
  assert.equal(f.stream.sendControl(ws, { type: 'control', value: 'x' }), false);
  assert.equal(ws.closeCode, 1013);
});

test('one control message over 1 MiB is sent on an idle socket (search cache, long history)', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const ws = new FakeSocket();
  f.stream.register(ws);
  assert.equal(f.stream.sendControl(ws, { type: 'transcript.cache', value: 'x'.repeat(BACKLOG_HIGH_WATER + 10) }), true);
  assert.equal(ws.closeCode ?? null, null);
  assert.equal(messages(ws, 'transcript.cache').length, 1);
});

test('idle stream for over 30s does not trigger false-positive ack-stall on fresh output', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a');
  const ws = new FakeSocket({ autoAck: false });
  f.stream.register(ws);
  await f.stream.subscribe(ws, {
    id: 'a', strategy: 'auto', cursor: { generation: session.outputGeneration, seq: 0 },
  });
  ws.messages.length = 0;
  const state = f.stream._stateFor(ws);
  state.lastAckAt = Date.now() - ACK_STALL_MS - 5000;
  session.replayRing.append('hello', 0);
  session.outputSeq = 5;
  f.stream.deliverOutput('a');
  f.sweep();
  assert.equal(messages(ws, 'session.resyncRequired').length, 0, 'freshly sent frame must not stall');
  state.inFlight[0].sentAt = Date.now() - ACK_STALL_MS - 1;
  f.sweep();
  assert.equal(messages(ws, 'session.resyncRequired').at(-1).reason, 'ack-stall');
});

test('snapshot capture tolerates advanced atSeq within outputSeq and rejects out-of-range atSeq', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a', 'first', 'g1');
  let release;
  f.captures.set('a', () => new Promise(resolve => { release = resolve; }));
  const ws = new FakeSocket();
  f.stream.register(ws);
  const pending = f.stream.subscribe(ws, { id: 'a', strategy: 'snapshot' });
  await Promise.resolve();
  session.replayRing.append('more', session.outputSeq);
  session.outputSeq += 4;
  release({ data: 'snap-advanced', atSeq: 9, cols: 80, rows: 24 });
  assert.equal(await pending, true);
  assert.equal(messages(ws, 'session.resyncRequired').length, 0);
  assert.equal(messages(ws, 'session.snapshot').at(-1).atSeq, 9);

  ws.messages.length = 0;
  f.captures.set('a', async () => ({ data: 'bad', atSeq: 2, cols: 80, rows: 24 }));
  assert.equal(await f.stream.subscribe(ws, { id: 'a', strategy: 'snapshot' }), false);
  assert.equal(messages(ws, 'session.resyncRequired').at(-1).reason, 'snapshot-sequence-mismatch');
});

test('isCurrent rejects stale planning snapshot after backpressure interrupts phase', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a', 'init', 'g1');
  f.add('b', 'init', 'g2');
  let release;
  f.captures.set('a', () => new Promise(resolve => { release = resolve; }));
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'b', slot: 'side1', strategy: 'snapshot' });
  await new Promise(resolve => setImmediate(resolve));
  const pending = f.stream.subscribe(ws, { id: 'a', strategy: 'snapshot' });
  await Promise.resolve();
  ws.messages.length = 0;
  ws.bufferedAmount = BACKLOG_HIGH_WATER + 1;
  const b = f.sessions.get('b');
  b.replayRing.append('x', b.outputSeq);
  b.outputSeq += 1;
  f.stream.deliverOutput('b');
  assert.equal(f.stream._stateFor(ws).phase, 'network-backpressured');
  release({ data: 'late-snap', atSeq: 4, cols: 80, rows: 24 });
  assert.equal(await pending, false);
  assert.equal(f.stream._stateFor(ws).phase, 'network-backpressured');
  assert.equal(messages(ws, 'session.snapshot').length, 0);
});

test('beginDelta marks missed bytes replay:true and post-target live bytes replay:false', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const session = f.add('a', 'missed', 'g1');
  const ws = new FakeSocket();
  f.stream.register(ws);
  await f.stream.subscribe(ws, { id: 'a', strategy: 'auto', cursor: { generation: 'g1', seq: 0 } });
  session.replayRing.append('LIVE', session.outputSeq);
  session.outputSeq += 4;
  f.stream.deliverOutput('a');
  assert.deepEqual(messages(ws, 'output').map(m => [m.data, m.replay]), [
    ['missed', true],
    ['LIVE', false],
  ]);
});

test('a failed snapshot asks the client to resubscribe instead of streaming without one', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a', 'hello', 'g1');
  f.captures.set('a', async () => { throw new Error('terminal capture is disposed'); });
  const ws = new FakeSocket();
  f.stream.register(ws);
  assert.equal(await f.stream.subscribe(ws, { id: 'a', strategy: 'snapshot' }), false);
  assert.equal(messages(ws, 'session.resyncRequired').length, 1);
  assert.equal(messages(ws, 'session.snapshot').length, 0);
});

test('typing takes ownership and applies that browser size; a same-session resync keeps ownership', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a');
  const one = new FakeSocket();
  const two = new FakeSocket();
  f.stream.register(one); f.stream.register(two);
  await f.stream.subscribe(one, { id: 'a', strategy: 'snapshot', claimResize: true, cols: 100, rows: 30 });
  await f.stream.subscribe(two, { id: 'a', strategy: 'snapshot', claimResize: false, cols: 140, rows: 40 });
  assert.equal(f.stream._resizeOwner('a'), one);
  // `two` is not the owner: its pane resize is refused but remembered.
  assert.equal(f.stream.resize(two, { id: 'a', cols: 150, rows: 41 }), false);
  f.stream.claimResize(two, 'a', true);   // what an `input` message does
  assert.equal(f.stream._resizeOwner('a'), two);
  assert.deepEqual(f.resizes.at(-1), { id: 'a', cols: 150, rows: 41 });

  // A resync of the same session by its owner (no claim) keeps ownership.
  await f.stream.subscribe(two, { id: 'a', strategy: 'snapshot', claimResize: false, cols: 150, rows: 41 });
  assert.equal(f.stream._resizeOwner('a'), two);
  assert.equal(f.stream.resize(two, { id: 'a', cols: 160, rows: 42 }), true);
  assert.equal(f.stream.resize(one, { id: 'a', cols: 90, rows: 20 }), false);
});

test('on a real WebSocket a large control message does not make the next small one close the socket', async t => {
  const { WebSocketServer, WebSocket } = require('ws');
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1',
    perMessageDeflate: { threshold: 16 * 1024, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 3 } } });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const f = fixture(t);
  t.after(() => f.stream.stop());
  const connected = new Promise(resolve => server.once('connection', resolve));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  t.after(() => client.terminate());
  const received = [];
  let closeCode = null;
  client.on('message', raw => received.push(JSON.parse(raw).type));
  client.on('close', code => { closeCode = code; });
  const ws = await connected;
  f.stream.register(ws);
  // Incompressible 3 MiB, as a transcript cache of many sessions can be.
  const noise = require('node:crypto').randomBytes(3 * 1024 * 1024).toString('base64');
  assert.equal(f.stream.sendControl(ws, { type: 'transcript.cache', noise }), true);
  assert.ok(ws.bufferedAmount > BACKLOG_HIGH_WATER, `buffered ${ws.bufferedAmount}`);
  assert.equal(f.stream.sendControl(ws, { type: 'status' }), true);
  for (let i = 0; i < 100 && received.length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(received, ['transcript.cache', 'status']);
  assert.equal(closeCode, null);
});

test('typing never applies the size of a subscriber that could not measure its pane', async t => {
  const f = fixture(t);
  t.after(() => f.stream.stop());
  f.add('a');
  const owner = new FakeSocket();
  const unmeasured = new FakeSocket();
  f.stream.register(owner); f.stream.register(unmeasured);
  await f.stream.subscribe(owner, { id: 'a', strategy: 'snapshot', claimResize: true, cols: 130, rows: 40 });
  // The client's fallback 80x24, sent without a claim because the pane was not measured.
  await f.stream.subscribe(unmeasured, { id: 'a', strategy: 'snapshot', claimResize: false, cols: 80, rows: 24 });
  f.resizes.length = 0;
  f.stream.claimResize(unmeasured, 'a', true);   // an input message from that browser
  assert.deepEqual(f.resizes, [], 'no size to apply');
  assert.equal(f.stream._resizeOwner('a'), unmeasured);
  // Once it reports a real size, that size is remembered and applied on the next claim.
  assert.equal(f.stream.resize(unmeasured, { id: 'a', cols: 90, rows: 30 }), true);
  assert.deepEqual(f.resizes, [{ id: 'a', cols: 90, rows: 30 }]);
});

// ---- merged from dormant-history.test.js (the keep-list cut); wrapped in a function so its helpers stay private. ----
(() => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { HeadlessServer } = require('../../src/server');
  const { getProvider } = require('../../src/providers');

  test('fork reconnect reads no terminal histories until a dormant session is selected', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'clideck-history-check-'));
    const server = new HeadlessServer({port:0, dataDir, cwd:dataDir});
    try {
      await server.listen();
      server.persistence.register({id:'dormant', provider:getProvider('shell'), cwd:dataDir, cols:80, rows:24});
      server.persistence.appendHistory('dormant', 'SAVED HISTORY\r\n');
      server.persistence.flushHistory('dormant');
      const original = server.persistence.historyTail.bind(server.persistence);
      let reads = 0;
      server.persistence.historyTail = id => { reads++; return original(id); };
      const frames=[];
      const socket = {forkTransport:true, readyState:1, bufferedAmount:0, send:data=>frames.push(JSON.parse(data))};
      server.replayDormantSession(socket, server.persistence.get('dormant'));
      assert.equal(reads, 0);
      assert.ok(!frames.some(frame=>frame.type==='output'));
      await server.forkTransport.selectedHistory(socket, {sessionId:'dormant', requestId:'selected'});
      assert.equal(reads, 1);
      const reply = frames.find(frame=>frame.type==='session.history');
      assert.equal(reply.requestId, 'selected');
      assert.match(reply.data, /SAVED HISTORY/);
      assert.ok(Buffer.byteLength(reply.data) <= 1024*1024);
      reads = 0; frames.length = 0;
      // Legacy dimensions are normalized; rapid selection keeps only the latest queued capture.
      Object.assign(server.persistence.get('dormant'), {cols:900, rows:1});
      await Promise.all(['one','two','three'].map(requestId => server.forkTransport.selectedHistory(socket, {sessionId:'dormant',requestId})));
      assert.equal(reads, 2);
      assert.deepEqual(frames.filter(frame=>frame.type==='session.history').map(frame=>frame.requestId), ['three']);
    } finally { await server.close(); rmSync(dataDir, {recursive:true, force:true}); }
  });
})();

// ---- merged from terminal-size.test.js (the keep-list cut); wrapped in a function so its helpers stay private. ----
(() => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const {
    normalizeTerminalSize,
    requireTerminalSize,
  } = require('../../src/fork/terminal-size');

  test('terminal sizes default only when absent and accept inclusive bounds', () => {
    assert.deepEqual(normalizeTerminalSize(), { ok: true, cols: 80, rows: 24 });
    assert.deepEqual(normalizeTerminalSize(undefined, 300), { ok: true, cols: 80, rows: 300 });
    assert.deepEqual(normalizeTerminalSize(20, 5), { ok: true, cols: 20, rows: 5 });
    assert.deepEqual(normalizeTerminalSize(500, 300), { ok: true, cols: 500, rows: 300 });
  });

  test('terminal sizes reject supplied coercions, unsafe numbers, and out-of-range values', () => {
    for (const [cols, rows] of [
      [null, 24], ['80', 24], [80, null], [80, '24'],
      [19, 24], [501, 24], [80, 4], [80, 301],
      [Number.MAX_SAFE_INTEGER + 1, 24], [80, 5.5],
    ]) {
      assert.equal(normalizeTerminalSize(cols, rows).ok, false, `${cols} x ${rows}`);
      assert.throws(() => requireTerminalSize(cols, rows), RangeError);
    }
  });
})();
