const test = require('node:test');
const assert = require('node:assert/strict');
const { ServerCapture } = require('../../src/fork/server-capture');

const loadShared = () => import('../../public/js/terminal-shared.js');
const { Terminal } = require('@xterm/headless');

test('the browser terminal answers no query, and keys that look like replies are input', async () => {
  // createXterm is the one place the app silences its terminals; build through it, on the headless class.
  globalThis.window = { Terminal };
  const { createXterm, isDroppedInput } = await loadShared();
  const emitted = [];
  const term = createXterm({ cols: 80, rows: 24 });
  try {
    term.onData(data => emitted.push(data));
    const queries = '\x1b[>0q\x1b[6n\x1b[5n\x1b[?6n\x1b[c\x1b[>c\x1b[=c\x1b[?2026$p\x1b[4$p\x1b[?u\x1bP$qm\x1b\\';
    await new Promise(resolve => term.write('ready\r\n' + queries, resolve));
    assert.deepEqual(emitted, [], 'no query is answered');
    term.input('typed');
    assert.deepEqual(emitted, ['typed']);
    // The same queries, unsilenced, are answered: the handlers are what keeps them quiet.
    const plain = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const answered = [];
    plain.onData(data => answered.push(data));
    await new Promise(resolve => plain.write(queries, resolve));
    plain.dispose();
    assert.ok(answered.length >= 6, 'negative control: ' + answered.length);
  } finally { term.dispose(); delete globalThis.window; }
  assert.equal(isDroppedInput('\x1b[?997;1n'), true, 'the colour-scheme notification xterm raises itself is dropped');
  assert.equal(isDroppedInput('\x1b[I\x1b[O'), true);
  for (const input of ['', 'x', '\x1b[A', '\x1b[1;2R', '\x1b[1;5R', '\x1b[24;80R', '\x1b[Ia', '\x1b[200~\x1b[I\x1b[201~']) assert.equal(isDroppedInput(input), false, JSON.stringify(input));
});

test('headless owns each query response and snapshots never repeat version queries', async () => {
  const reports = [];
  const capture = new ServerCapture({ cols: 80, rows: 24, onReply: s => reports.push(s) });
  try {
    const text = 'ready\r\n\x1b[>0q\x1b[6n\x1b[c';
    capture.write(text, text.length);
    await capture.barrier(text.length);
    assert.equal(reports.length, 3);
    assert.ok(reports.some(reply => reply.includes('xterm.js(')));
    const snapshot = await capture.snapshot();
    assert.doesNotMatch(snapshot.data, /\x1b\[>0q/);
    assert.match(snapshot.data, /ready/);
    const restored = new ServerCapture({ cols: 80, rows: 24, onReply: s => reports.push(s) });
    try { restored.write(snapshot.data, snapshot.data.length); await restored.barrier(snapshot.data.length); } finally { restored.dispose(); }
    assert.equal(reports.length, 3);
  } finally { capture.dispose(); }
});
