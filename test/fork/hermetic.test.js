// Fork: the test environment itself. test-support/hermetic.js is preloaded by `npm test`; these checks fail if it is
// not (for example when a file is run as plain `node --test file`) or if a change weakens it.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { realpathSync, statSync } = require('node:fs');
const { homedir, tmpdir } = require('node:os');
const { join } = require('node:path');
const { runCli } = require('../../test-support/run-cli');

// Fail fast, never hang: without the preload (plain `node --test`) nothing below is safe to run.
test('the preload is active (run the suite with npm test)', () => {
  assert.equal(process.env.CLIDECK_TEST_HERMETIC, '1', 'run the suite with `npm test`, which preloads test-support/hermetic.js');
});

test('HOME, TMPDIR and XDG dirs are a private root, and the shell is /bin/sh with no history', () => {
  const root = join(realpathSync(process.env.TMPDIR), '..');
  assert.match(root, /clideck-test-/);
  assert.equal(homedir(), process.env.HOME);
  assert.ok(statSync(process.env.HOME).isDirectory());
  assert.equal(tmpdir(), process.env.TMPDIR);
  assert.ok(process.env.XDG_CONFIG_HOME.startsWith(process.env.HOME));
  assert.equal(process.env.SHELL, '/bin/sh');
  assert.equal(process.env.HISTFILE, '/dev/null');
});

test('no engine address, port or hook token is inherited, and git ignores user and system config', () => {
  for (const key of ['CLIDECK_PORT', 'CLIDECK_SESSION_ID', 'CLIDECK_NEXT_SESSION_ID', 'CLIDECK_HOOK_TOKEN', 'PORT']) {
    assert.equal(process.env[key], undefined, key);
  }
  assert.equal(process.env.CLIDECK_URL, 'http://127.0.0.1:1');
  assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
});

test('the CLI with no engine URL reaches the closed port, never the default engine port', async () => {
  assert.equal(process.env.CLIDECK_TEST_HERMETIC, '1', 'refusing to run the CLI without the preload');
  const result = await runCli(['agents', '--json'], { CLIDECK_SESSION_ID: 'none' });
  assert.notEqual(result.code, 0);
  assert.match(`${result.stderr}${result.stdout}`, /127\.0\.0\.1:1\b|ECONNREFUSED|reach|not running|fetch failed/i);
  assert.doesNotMatch(`${result.stderr}${result.stdout}`, /:4000/);
});

test('a connection to a non-loopback address is refused in process', async () => {
  assert.equal(process.env.CLIDECK_TEST_HERMETIC, '1', 'refusing to try a real connection without the preload');
  const error = await new Promise((resolve) => {
    const socket = net.connect({ host: '192.0.2.1', port: 9 });
    socket.once('error', resolve);
    socket.once('connect', () => { socket.destroy(); resolve(null); });
  });
  assert.equal(error?.code, 'EHERMETIC');
  const loopback = await new Promise((resolve) => {
    const server = net.createServer((s) => s.end()).listen(0, '127.0.0.1', () => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => { socket.destroy(); server.close(); resolve(true); });
    });
  });
  assert.equal(loopback, true, 'loopback still works');
});
