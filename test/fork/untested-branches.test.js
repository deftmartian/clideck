// Fork: branches the review found with no test (archive source path checks, source recovery, the monitor cap,
// the Codex usage tail limit). Each assertion names the behaviour, and each case fails if its branch is removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ArchiveSource } = require('../../src/archive-source');
const { Monitors } = require('../../src/monitors');
const { readLatestCodexUsage } = require('../../src/context-usage');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function firstEmit({ path, root }) {
  const got = [];
  const source = new ArchiveSource({ path, root, since: '2026-10-13T05:00:00Z', emit: async (type, data) => got.push({ type, data }) });
  await source.attach();
  return got;
}

test('an archive source refuses a relative path, a non-.jsonl file, a missing root and a path outside the profile', async (t) => {
  const root = tempDir(t, 'clideck-src-root-');
  const outside = tempDir(t, 'clideck-src-out-');
  fs.writeFileSync(join(root, 'a.txt'), 'x');
  fs.writeFileSync(join(outside, 'b.jsonl'), '{}\n');
  fs.symlinkSync(join(outside, 'b.jsonl'), join(root, 'link.jsonl'));
  for (const [label, path, rootArg] of [
    ['relative path', 'a.jsonl', root],
    ['wrong extension', join(root, 'a.txt'), root],
    ['no root', join(root, 'a.jsonl'), ''],
    ['outside the profile', join(outside, 'b.jsonl'), root],
    ['symlink out of the profile', join(root, 'link.jsonl'), root],
  ]) {
    const got = await firstEmit({ path, root: rootArg });
    assert.equal(got[0]?.type, 'source.unavailable', label);
  }
});

test('an archive source refuses a directory named like a transcript and reports recovery once it becomes a file', async (t) => {
  const root = tempDir(t, 'clideck-src-dir-');
  const path = join(root, 'run.jsonl');
  fs.mkdirSync(path);
  const got = [];
  const source = new ArchiveSource({ path, root, since: '2026-10-13T05:00:00Z', emit: async (type, data) => got.push({ type, data }) });
  await source.attach();
  assert.equal(got.at(-1).type, 'source.unavailable');
  assert.match(got.at(-1).data.reason, /EISDIR|regular file/);
  fs.rmdirSync(path);
  fs.writeFileSync(path, '{"timestamp":"2026-10-13T05:00:01Z","type":"first"}\n');
  await source.read();
  assert.equal(got.filter((row) => row.type === 'source.recovered').length, 1);
});

test('the monitor store refuses the 101st monitor', async (t) => {
  const dir = tempDir(t, 'clideck-monitor-cap-');
  const manager = new Monitors({ dataDir: dir, now: () => 100_000, timers: { setTimeout: () => 1, clearTimeout() {} }, run: async () => ({ code: 0, stdout: '', stderr: '' }) });
  manager.start();
  t.after(() => manager.close());
  const base = { command: 'true', cwd: dir, sessionId: 'a', mode: 'change', everyMs: 30_000, at: null, once: false, resumeSession: false };
  for (let i = 0; i < 100; i += 1) manager.add({ ...base, name: `m${i}` });
  assert.throws(() => manager.add({ ...base, name: 'one too many' }), /At most 100 monitors/);
  assert.equal(manager.rows.length, 100);
});

test('Codex usage is read from the last 256 KiB of a long transcript and a record before that is not seen', (t) => {
  const dir = tempDir(t, 'clideck-usage-tail-');
  const usage = (total) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { total_tokens: total }, model_context_window: 200_000 } } });
  const pad = JSON.stringify({ type: 'event_msg', payload: { type: 'other', filler: 'x'.repeat(1000) } });
  const lines = (prefix, count) => Array.from({ length: count }, () => pad).join('\n') + (count ? '\n' : '') + prefix;
  const withTail = join(dir, 'tail.jsonl');
  fs.writeFileSync(withTail, `${usage(60_000)}\n${lines(usage(120_000), 20)}\n`);
  const found = readLatestCodexUsage(withTail);
  assert.equal(found?.usedTokens, 120_000, 'the newest record in the tail wins');
  const buried = join(dir, 'buried.jsonl');
  fs.writeFileSync(buried, `${usage(60_000)}\n${Array.from({ length: 400 }, () => pad).join('\n')}\n`);
  assert.equal(readLatestCodexUsage(buried), null, 'a record more than 256 KiB from the end is outside the tail');
});
