'use strict';
// Fork: `clideck changes` (src/fork/cli.js) end to end: the real CLI process against a real engine and a real
// repository. Argument errors fail before any request; the engine resolves the revision and broadcasts one
// changes.open; no connected browser is a failure, not a silent success.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HeadlessServer } = require('../../src/server');
const { runCli } = require('../../test-support/run-cli');

class FakeSession extends EventEmitter {
  constructor(id, cwd) {
    super();
    Object.assign(this, { id, name: id, provider: { id: 'shell' }, cwd, cols: 100, rows: 30, status: 'idle',
      turnOpen: false, closeRequested: false, closed: false, menu: [], latestUpdate: '' });
  }
  close() { this.closed = true; }
  waitForClose() { return Promise.resolve(); }
}

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();

async function withEngine(t, fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-changes-cli-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const repo = join(dataDir, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@e.invalid');
  writeFileSync(join(repo, 'src', 'a.txt'), 'one\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'root');
  writeFileSync(join(repo, 'src', 'a.txt'), 'two\n'); git(repo, 'commit', '-qam', 'second');
  const server = new HeadlessServer({ port: 0, dataDir: join(dataDir, 'data'), autoSaveMs: 0 });
  const session = new FakeSession('cli-session', repo);
  server.persistence.register(session); server.sessions.set(session.id, session);
  const events = [];
  // A connected browser as server.broadcast sees one (server.close() closes every client, so it has close() too).
  const browser = { readyState: 1, send: (text) => events.push(JSON.parse(text)), close() {} };
  try {
    const { httpUrl } = await server.listen();
    const env = { CLIDECK_URL: httpUrl, CLIDECK_SESSION_ID: session.id };
    await fn({ server, session, repo, env, events, browser, httpUrl });
  } finally { await server.close(); }
}
const opened = (events) => events.filter((event) => event.type === 'changes.open');

test('clideck changes: argument errors fail before any request is made', async (t) => {
  await withEngine(t, async ({ env, events, server, browser, repo }) => {
    server.clients.add(browser);
    for (const [args, message] of [
      [['--commit', 'HEAD', '--range', 'a..b'], /either --commit or --range/],
      [['--scope', 'staged', '--commit', 'HEAD'], /one or the other/],
      [['--scope', 'everything'], /--scope must be one of/],
      [['--scope', 'staged', '--base', 'main'], /--base applies to --scope branch only/],
      [['--range', 'main'], /--range takes/],
      [['--commit'], /--commit requires a value/],
      [['--commit', 'HEAD', '--commit', 'HEAD~1'], /given twice/],
      [['--path', '/etc'], /Unknown changes argument: --path/],
      [['positional'], /Unknown changes argument/],
      // Object.prototype's names are not options (they used to find its members and pass a function along).
      [['constructor', 'x'], /Unknown changes argument: constructor/],
      [['__proto__', 'x'], /Unknown changes argument: __proto__/],
      [['toString', 'x'], /Unknown changes argument: toString/],
      [['hasOwnProperty=x'], /Unknown changes argument: hasOwnProperty=x/],
      // an option is never taken as the value of the one before it
      [['--file', '--split'], /--file requires a value/],
      [['--commit', '--file', 'x'], /--commit requires a value/],
      [['--repo', '--help'], /--repo requires a value/],
      [['--scope', '-h'], /--scope requires a value/],
      [['--url', '--split'], /--url requires a value/],
      [['--file='], /--file requires a value/],
      [['--split=yes'], /Unknown changes argument: --split=yes/],
      [['--commit=HEAD', '--commit', 'HEAD'], /--commit was given twice/],
    ]) {
      const result = await runCli(['changes', ...args], env, '', repo);
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, message, args.join(' '));
    }
    assert.deepEqual(opened(events), [], 'nothing was sent');
    const help = await runCli(['changes', '--help'], env);
    assert.equal(help.code, 0); assert.match(help.stdout, /^Usage: clideck changes/); assert.match(help.stdout, /pinned tab/);
    const usage = await runCli(['--help'], { CLIDECK_URL: 'http://127.0.0.1:9' });
    assert.match(usage.stdout, /clideck changes \[--scope <scope> \| --base <ref> \| --commit <rev> \| --range <a>\.\.<b>\]/);
    const outside = await runCli(['changes'], { CLIDECK_URL: env.CLIDECK_URL, CLIDECK_SESSION_ID: '' }, '', repo);
    assert.equal(outside.code, 1); assert.match(outside.stderr, /CLIDECK_SESSION_ID is missing/);
  });
});

test('clideck changes: a commit from a subfolder opens pinned; with no browser connected it fails', async (t) => {
  await withEngine(t, async ({ env, events, server, browser, repo, session }) => {
    const none = await runCli(['changes', '--commit', 'HEAD'], env, '', repo);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /No CliDeck browser window is connected/);
    server.clients.add(browser);
    const result = await runCli(['changes', '--commit', 'HEAD', '--file', 'a.txt', '--split'], env, '', join(repo, 'src'));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Opened Commit [0-9a-f]{7} of repo in the Changes view\.$/m);
    const [event] = opened(events);
    assert.equal(event.sessionId, session.id);
    assert.equal(event.request.mode, 'pinned');
    assert.equal(event.request.to, git(repo, 'rev-parse', 'HEAD')); assert.equal(event.request.from, git(repo, 'rev-parse', 'HEAD~1'));
    assert.equal(event.request.file, 'src/a.txt', '--file is resolved against the CLI folder, then made relative to the repository');
    assert.equal(event.request.split, true);
    assert.equal(event.request.repoPath, realpathSync(repo));
    // The browser can then ask for exactly that diff with the ids alone.
    const summary = await fetch(`${env.CLIDECK_URL}/api/changes/summary?sessionId=${session.id}&repo=${event.request.repo}&scope=pinned&from=${event.request.from}&to=${event.request.to}`).then((r) => r.json());
    assert.deepEqual(summary.files.map((f) => f.path), ['src/a.txt']);
  });
});

test('clideck changes: --opt=value works, and a repository-root path typed from a subfolder still finds the file', async (t) => {
  await withEngine(t, async ({ env, events, server, browser, repo }) => {
    server.clients.add(browser);
    // `src/a.txt` typed inside src/: src/src/a.txt does not exist, so the repository root names it.
    const result = await runCli(['changes', '--commit=HEAD', '--file', 'src/a.txt'], env, '', join(repo, 'src'));
    assert.equal(result.code, 0, result.stderr);
    const [event] = opened(events);
    assert.equal(event.request.mode, 'pinned');
    assert.equal(event.request.file, 'src/a.txt');
    // and the CLI-folder reading still comes first
    const local = await runCli(['changes', '--scope=staged', '--file=a.txt'], env, '', join(repo, 'src'));
    assert.equal(local.code, 0, local.stderr);
    assert.deepEqual(opened(events).slice(1).map((e) => [e.request.scope, e.request.file]), [['staged', 'src/a.txt']]);
  });
});

test('clideck changes: engine refusals exit non-zero with the engine’s message', async (t) => {
  await withEngine(t, async ({ env, server, browser, repo, events }) => {
    server.clients.add(browser);
    for (const [args, message] of [
      [['--commit', 'no-such-branch'], /Not a commit in this repository: no-such-branch/],
      [['--commit', 'HEAD:src/a.txt'], /Invalid commit/],
      [['--range', 'main...--output=x'], /Invalid range end/],
      [['--base', 'no-such-branch'], /is not a branch of this repository/],
      [['--file', '/etc/passwd'], /not inside the repository/],
      [['--repo', tmpdir()], /not inside a Git repository/],
    ]) {
      const result = await runCli(['changes', ...args], env, '', repo);
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, message, args.join(' ') + ': ' + result.stderr);
    }
    assert.deepEqual(opened(events), []);
    const live = await runCli(['changes', '--scope', 'staged'], env, '', repo);
    assert.equal(live.code, 0, live.stderr);
    assert.deepEqual(opened(events).map((event) => [event.request.mode, event.request.scope]), [['live', 'staged']]);
  });
});

test('clideck changes from a side shell opens in its agent session', async (t) => {
  await withEngine(t, async ({ env, events, server, browser, repo, session }) => {
    server.clients.add(browser);
    const side = Object.assign(new FakeSession('side-shell', repo), { sideOf: session.id });
    server.persistence.register(side); server.sessions.set(side.id, side);
    assert.equal(server.persistence.get(side.id).sideOf, session.id);
    const result = await runCli(['changes'], { ...env, CLIDECK_SESSION_ID: side.id }, '', repo);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(opened(events).map((event) => event.sessionId), [session.id]);
  });
});
