const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../lib/engine.cjs');

// A forward step of the wall clock moves Linux boot time, so a live engine's start time lands after the `startedAt` its
// lock recorded and the reused-pid rule fires. An engine that still answers on the lock's url must count as running.
test('a live engine is not replaced because the clock stepped forward', { timeout: 10000 }, async t => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1' })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clideck-lock-clock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${server.address().port}`;
  // This process is the "engine": it started well after the (stepped) lock time, which is what a clock jump looks like.
  await fs.writeFile(path.join(directory, 'server.lock'), JSON.stringify({ pid: process.pid, url,
    startedAt: new Date(Date.now() - 4 * 3600_000).toISOString() }));
  const engine = new Engine({ dataDir: directory, profile: directory, timeout: 2000,
    runtime: () => { throw new Error('must not start a second engine over a live one'); } });
  const state = await engine.start();
  assert.equal(state.state, 'ready', state.error);
  assert.equal(state.pid, process.pid);
});
