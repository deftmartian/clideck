// capture.write() queues and returns nothing; the barrier is what waits for it to be parsed.
const write = (target, data, seq, options) => { target.write(data, seq, options); return target.barrier(seq); };
const MENU_LINES = 80;
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CAPTURE_HIGH_WATER,
    MAX_SNAPSHOT_BYTES,
  ServerCapture,
} = require('../../src/fork/server-capture');

async function screenAfter(data, options = {}) {
  const capture = new ServerCapture(options);
  await write(capture, data, String(data).length);
  const lines = await capture.lines();
  capture.dispose();
  return lines;
}

test('headless capture handles rewrites, erase/cursor sequences, wrapping, and Unicode', async () => {
  const lines = await screenAfter(
    'progress 1%\rprogress 99%\x1b[K\r\nalpha\x1b[2DXY\r\n界🙂abcdef',
    { cols: 20, rows: 5 },
  );
  assert.match(lines.join('\n'), /progress[\s\S]*99%/);
  assert.ok(lines.some(line => line.includes('alpXY')));
  assert.ok(lines.some(line => line.includes('界🙂')));
  assert.ok(lines.length >= 3);
});

test('headless capture preserves alternate-screen state and resize reflow', async () => {
  const capture = new ServerCapture({ cols: 20, rows: 5 });
  await write(capture, 'primary\r\nline\x1b[?1049halt screen', 35);
  assert.ok((await capture.lines()).join('').includes('alt screen'));
  capture.resize(24, 6);
  const snapshot = await capture.snapshot();
  assert.equal(snapshot.cols, 24);
  assert.equal(snapshot.rows, 6);
  assert.equal(snapshot.atSeq, 35);
  assert.match(snapshot.data, /alt/);
  capture.dispose();
});

test('serialization is ordered, bounded, and never cut mid-sequence', async () => {
  const capture = new ServerCapture({ cols: 80, rows: 24 });
  let seq = 0;
  for (let index = 0; index < 1300; index += 1) {
    const data = `\x1b[3${index % 8}mrow-${String(index).padStart(4, '0')}-${'x'.repeat(120)}\x1b[0m\r\n`;
    seq += data.length;
    write(capture, data, seq);
  }
  const snapshot = await capture.snapshot(5000);
  assert.ok(snapshot.bytes <= MAX_SNAPSHOT_BYTES);
  assert.ok(snapshot.scrollback <= 1000);
  assert.equal(snapshot.atSeq, seq);
  const restored = new ServerCapture({ cols: snapshot.cols, rows: snapshot.rows });
  await write(restored, snapshot.data, snapshot.atSeq);
  const restoredLines = await restored.lines();
  assert.ok(restoredLines.some(line => line.includes('row-1299')));
  restored.dispose();
  capture.dispose();
});

test('terminal query replies are surfaced once through the adapter', async () => {
  const replies = [];
  const capture = new ServerCapture({ cols: 80, rows: 24, onReply: data => replies.push(data) });
  await write(capture, '\x1b[6n\x1b[c', 7);
  assert.equal(replies.filter(reply => /R$/.test(reply)).length, 1, 'DSR produces one cursor response');
  assert.equal(replies.filter(reply => /c$/.test(reply)).length, 1, 'DA produces one device response');
  capture.dispose();
});

test('capture writes coalesce and sequence barriers wait for committed output', async () => {
  const capture = new ServerCapture({ cols: 80, rows: 24 });
  const writes = [];
  let passes = 0;
  const parse = capture.terminal.write.bind(capture.terminal);
  capture.terminal.write = (...args) => { passes += 1; return parse(...args); };
  let seq = 0;
  for (let index = 0; index < 200; index += 1) {
    const data = `row-${index}\r\n`;
    seq += data.length;
    writes.push(write(capture, data, seq));
  }
  await capture.barrier(seq);
  assert.ok(passes < writes.length / 4, `${passes} parse passes`);
  assert.equal(capture.processedSeq, seq);
  assert.ok((await capture.lines({ atSeq: seq })).some(line => line.includes('row-199')));
  await Promise.all(writes);
  capture.dispose();
});

test('capture lag pauses and resumes its PTY source without dropping input', async () => {
  let pauses = 0;
  let resumes = 0;
  const capture = new ServerCapture({
    cols: 500,
    rows: 300,
    onPause: () => { pauses += 1; },
    onResume: () => { resumes += 1; },
  });
  const data = `${'x'.repeat(CAPTURE_HIGH_WATER + 4096)}\r\nCAPTURE_TAIL`;
  const pending = write(capture, data, data.length);
  assert.equal(capture.sourcePaused, true);
  await pending;
  assert.equal(capture.queuedBytes, 0);
  assert.equal(pauses, 1);
  assert.equal(resumes, 1);
  assert.ok((await capture.lines({ limit: MENU_LINES })).some(line => line.includes('CAPTURE_TAIL')));
  capture.dispose();
});

test('menu capture can inspect only the latest 80 lines', async () => {
  const capture = new ServerCapture({ cols: 80, rows: 24 });
  const text = Array.from({ length: 160 }, (_, index) => `line-${index}`).join('\r\n');
  await write(capture, text, text.length);
  const lines = await capture.lines({ limit: MENU_LINES });
  assert.equal(lines.length, MENU_LINES);
  assert.equal(lines.some(line => line.includes('line-0')), false);
  assert.ok(lines.some(line => line.includes('line-159')));
  capture.dispose();
});

test('suppressReplies drops replies for replayed queries while preserving live replies', async () => {
  const replies = [];
  const capture = new ServerCapture({ cols: 80, rows: 24, onReply: data => replies.push(data) });
  const replayWrite = write(capture, '\x1b[6n\x1b[c', 7, { suppressReplies: true });
  const liveWrite = write(capture, '\x1b[6n', 11);
  await Promise.all([replayWrite, liveWrite]);
  assert.equal(replies.filter(reply => /c$/.test(reply)).length, 0, 'replayed DA query is suppressed');
  assert.equal(replies.filter(reply => /R$/.test(reply)).length, 1, 'live DSR query still replies');
  capture.dispose();
});

test('empty write waits for queued writes before advancing processedSeq', async () => {
  const capture = new ServerCapture({ cols: 80, rows: 24 });
  const first = write(capture, 'hello', 5);
  const empty = write(capture, '', 10);
  assert.equal(capture.processedSeq, 0, 'empty write must not jump processedSeq ahead of queued data');
  await Promise.all([first, empty]);
  assert.equal(capture.processedSeq, 10);
  capture.dispose();
});

test('oversize scrollback=0 snapshot falls back to bounded viewport text instead of throwing', async () => {
  const capture = new ServerCapture({ cols: 80, rows: 10 });
  await write(capture, 'VISIBLE_ROW\r\n', 13);
  capture.serializer.serialize = () => 'x'.repeat(MAX_SNAPSHOT_BYTES + 100);
  const snap = await capture.snapshot(100);
  assert.equal(snap.truncated, true);
  assert.ok(snap.bytes <= MAX_SNAPSHOT_BYTES);
  assert.match(snap.data, /VISIBLE_ROW/);
  capture.dispose();
});

test('a query reply from a live write is not swallowed by a replay write queued behind it', async () => {
  const replies = [];
  const capture = new ServerCapture({ cols: 80, rows: 24, onReply: data => replies.push(data) });
  try {
    write(capture, '\x1b[6n', 4);                        // live: its reply must reach the PTY
    const replay = write(capture, '\x1b[6n', 8, { suppressReplies: true });   // history seed: no reply
    await replay;
    assert.equal(replies.length, 1);
  } finally { capture.dispose(); }
});
