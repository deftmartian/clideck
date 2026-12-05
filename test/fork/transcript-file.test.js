'use strict';
// Fork: waitForNonemptyFile resolves when a transcript appears after the wait began (replaces transcript-ready.test.js,
// whose 40 ms timeout let a missed watcher pass), and still times out for an empty or missing file.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { waitForNonemptyFile } = require('../../src/transcript-file');

test('a transcript written shortly after the wait starts resolves well before the timeout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-transcript-ready-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'transcript.jsonl');
  const timeout = 1500;
  const started = Date.now();
  const ready = waitForNonemptyFile(path, timeout);
  setTimeout(() => writeFileSync(path, '{}\n'), 20);
  assert.equal(await ready, true);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < timeout / 2, `resolved on the file, not the timeout (${elapsed} ms)`);
});

test('an empty or missing transcript still times out', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-transcript-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const empty = join(dir, 'empty.jsonl');
  writeFileSync(empty, '');
  assert.equal(await waitForNonemptyFile(empty, 80), false);
  assert.equal(await waitForNonemptyFile(join(dir, 'missing'), 80), false);
});
