const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('http');
const { run, parseOptions } = require('../../src/cli');

function io() {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdin: { isTTY: true }, stdout: { write: (v) => { out.stdout += v; } }, stderr: { write: (v) => { out.stderr += v; } } } };
}

async function withServer(handler, body) {
  const requests = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, body: text ? JSON.parse(text) : null });
      const [status, payload] = handler(requests.at(-1));
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await body(`http://127.0.0.1:${server.address().port}`, requests); } finally { server.close(); }
}

test('spawn --wait prints the answer on stdout and the worktree and branch on stderr', async () => {
  await withServer(() => [200, { ok: true, answer: 'DONE', sessionId: 's1', worktree: '/data/worktrees/abc', branch: 'clideck/worker-abc' }], async (url) => {
    const { out, io: streams } = io();
    await run(['spawn', '--project', 'p', '--name', 'n', '--prompt', 'x', '--wait', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, streams);
    assert.equal(out.stdout, 'DONE\n');
    assert.equal(out.stderr, 'Worktree: /data/worktrees/abc (branch clideck/worker-abc)\n');
  });
});

test('spawn rejects contradictory options locally, before any request', async () => {
  await withServer(() => [200, { ok: true }], async (url, requests) => {
    for (const args of [['--project', 'p', '--no-project'], ['--preset', 'codex', '--command-id', 'c']]) {
      await assert.rejects(run(['spawn', ...args, '--prompt', 'x', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, io().io), /either --\w+ or --[\w-]+, not both/);
    }
    assert.equal(requests.length, 0);
  });
});

test('worker worktrees sends the action, and --prune is passed through and reported', async () => {
  const reply = { ok: true, pruned: 1, worktrees: [{ path: '/d/worktrees/a', branch: 'clideck/worker-a', state: 'removed', reason: 'finished, clean, and every commit is on another ref' }] };
  await withServer(() => [200, reply], async (url, requests) => {
    const listed = io();
    await run(['worker', 'worktrees', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, listed.io);
    const pruned = io();
    await run(['worker', 'worktrees', '--prune', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, pruned.io);
    assert.deepEqual(requests.map((r) => [r.body.action, r.body.prune, r.body.all]), [['worktrees', false, false], ['worktrees', true, false]]);
    await assert.rejects(run(['worker', 'worktrees', '--all', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, io().io), /only applies to --prune/);
    assert.match(listed.out.stdout, /only lists/);
    assert.match(pruned.out.stdout, /Removed 1 worktree and/);
  });
});

test('worker errors from the server print its message, not the bare code', async () => {
  await withServer(() => [409, { ok: false, error: 'worker_limit', message: 'At most 3 workers can run at once.' }], async (url) => {
    await assert.rejects(run(['spawn', '--project', 'p', '--prompt', 'x', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, io().io), /At most 3 workers/);
  });
});

test('ask no longer accepts the undocumented --session and --message aliases', () => {
  for (const flag of ['--session', '--message']) {
    assert.throws(() => parseOptions([flag, 'x'], {}, { allowSteer: true }), /Unknown option/);
  }
});

test('clideck errors prints the notices and reports a broken store beside them', async () => {
  const notices = [{ id: 'n1', operation: 'monitor', state: 'uncertain', message: 'It broke.', details: '' }];
  await withServer(() => [200, { notices, storeError: 'Cannot read errors.json.' }], async (url) => {
    const { out, io: streams } = io();
    await run(['errors', '--url', url], { CLIDECK_SESSION_ID: 'caller' }, streams);
    assert.match(out.stdout, /n1 \| monitor \| uncertain/);
    assert.match(out.stderr, /Notice store problem: Cannot read errors\.json\./);
  });
});
