// Fork: `clideck show --split` asks the viewing browser to open a preview beside the terminal. The request rides
// the LIVE content.show event only; it is never stored, so replay and reconnect cannot repeat it.
const test = require('node:test');
const { runCli } = require('../../test-support/run-cli');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve } = require('path');
const WebSocket = require('ws');
const { HeadlessServer } = require('../../src/server');
const { AGENT_SESSION_GUIDE, createAgentSessionGuide, MAX_GUIDE_BYTES } = require('../../src/agent-session-guide');

const CLI = resolve(__dirname, '../../bin/clideck.js');

class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: 'Viewer', provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '', prompts: [] });
  }
  close() { this.closed = true; this.emit('event', { type: 'session.closed' }); }
  waitForClose() { return Promise.resolve(); }
}

async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-show-split-'));
  const cwd = join(dataDir, 'project'); mkdirSync(cwd);
  writeFileSync(join(cwd, 'notes.md'), '# Notes\n');
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const caller = new FakeSession('split-caller', cwd);
  server.persistence.register(caller);
  server.sessions.set(caller.id, caller);
  const broadcasts = [];
  server.broadcast = (event) => broadcasts.push(event);
  try {
    const { httpUrl } = await server.listen();
    await fn({ server, caller, cwd, httpUrl, broadcasts, env: { CLIDECK_SESSION_ID: caller.id, CLIDECK_URL: httpUrl } });
  } finally { await server.close(); rmSync(dataDir, { recursive: true, force: true }); }
}

test('show --split marks only the live event; plain show does not', async () => {
  await withServer(async ({ cwd, env, broadcasts }) => {
    const plain = await runCli(['show', 'notes.md'], env, '', cwd);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(Object.hasOwn(broadcasts.at(-1), 'split'), false, 'plain show carries no split field');

    const split = await runCli(['show', 'notes.md', '--split'], env, '', cwd);
    assert.equal(split.code, 0, split.stderr);
    assert.equal(broadcasts.at(-1).type, 'content.show');
    assert.equal(broadcasts.at(-1).split, true);
    assert.equal(broadcasts.at(-1).reportErrors, true, 'agent-initiated, as every /show');

    const piped = await runCli(['show', '--stdin', '--kind', 'markdown', '--name', 'Piped', '--split'], env, '# piped', cwd);
    assert.equal(piped.code, 0, piped.stderr);
    assert.equal(broadcasts.at(-1).split, true, '--split works with --stdin');
  });
});

test('show --split is documented and refused with --template', async () => {
  const help = await runCli(['show', '--help'], {});
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--split/);
  const usage = await runCli(['--help'], {});
  assert.match(usage.stdout, /clideck show <path> \[--kind <kind>\] \[--split\]/);
  const template = await runCli(['show', '--template', '--split'], {});
  assert.notEqual(template.code, 0);
  assert.match(template.stderr, /--split/);
});

test('/show validates split, tolerates unknown fields, and never stores or replays the flag', async () => {
  await withServer(async ({ server, caller, httpUrl, broadcasts }) => {
    const post = (body) => fetch(`${httpUrl}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const base = { sessionId: caller.id, payload: '# hi', kind: 'markdown', name: 'Doc' };
    assert.equal((await post({ ...base, split: 'yes' })).status, 400, 'a non-boolean split is a bad request');
    assert.equal((await post({ ...base, split: 1 })).status, 400);
    const off = await post({ ...base, name: 'Off', split: false });
    assert.equal(off.status, 200);
    assert.equal(Object.hasOwn(broadcasts.at(-1), 'split'), false, 'split:false is the same as absent');
    // Version skew, newer client → this engine: an unknown field is ignored, never refused. An older engine
    // treats `split` the same way, which is what keeps a new CLI working against it.
    assert.equal((await post({ ...base, name: 'Future', futurePlacement: 'left' })).status, 200);

    const response = await post({ ...base, name: 'Split', split: true });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(Object.hasOwn(body, 'split'), false, 'the HTTP reply does not echo it');
    const live = broadcasts.at(-1);
    assert.equal(live.split, true);
    assert.equal(server.contentStore.get(live.contentId).split, undefined, 'not stored on the asset');
    assert.equal(JSON.stringify(server.contentStore.metadata(caller.id)).includes('split'), false, 'not in persisted asset metadata');

    const sent = [];
    const socket = { readyState: WebSocket.OPEN, send: (data) => sent.push(JSON.parse(data)) };
    await server.replayContent(socket, caller.id);
    const replayed = sent.filter((event) => event.type === 'content.show');
    assert.ok(replayed.some((event) => event.contentId === live.contentId), 'the split document is replayed');
    assert.ok(replayed.every((event) => event.replay === true && !Object.hasOwn(event, 'split')), 'replay never carries split');
  });
});

test('the agent guide mentions --split and stays within its budget with a full profile', () => {
  assert.match(AGENT_SESSION_GUIDE, /Add `--split` to show it beside the terminal instead of covering it/);
  assert.match(AGENT_SESSION_GUIDE, /you cannot close, move or resize panes/);
  // fork.20: git changes go to the Changes view, not through a piped diff preview.
  assert.match(AGENT_SESSION_GUIDE, /When the user asks to see git changes or a commit, use `clideck changes \[--scope staged\|--commit <rev>\|--range a\.\.\.b\] \[--file <path>\] \[--split\]` instead of piping `git diff` into `clideck show`/);
  assert.doesNotMatch(AGENT_SESSION_GUIDE, /git diff \| clideck show/);
  // The guide embeds this checkout's node and CLI paths, so measure it with placeholders of a fixed 60 bytes each.
  const portable = AGENT_SESSION_GUIDE.split(process.execPath).join('N'.repeat(60)).split(CLI).join('C'.repeat(60));
  assert.ok(Buffer.byteLength(portable) <= 6000, `base guide ${Buffer.byteLength(portable)} bytes`);
  const about = { name: 'N'.repeat(80), timeZone: 'Europe/Berlin', notes: 'x '.repeat(4000) };
  const commands = Array.from({ length: 24 }, (_, i) => ({ pluginName: 'Plugin ' + i, usage: 'plugin' + i + '/run <arg>', description: 'Does a thing. '.repeat(6) }));
  const full = createAgentSessionGuide(commands, about);
  assert.ok(Buffer.byteLength(full) <= MAX_GUIDE_BYTES, `full guide ${Buffer.byteLength(full)} > ${MAX_GUIDE_BYTES}`);
  assert.match(full, /--split/);
});
