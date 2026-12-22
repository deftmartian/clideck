'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { repairInstalledHooks } = require('../../src/fork/hook-repair');
const grokHooks = require('../../src/fork/grok-hooks');

function roots(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-hook-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, grokRoot: join(dir, 'grok'), antigravityRoot: join(dir, 'agy') };
}

test('nothing is created when neither hooks file exists', (t) => {
  const { dir, grokRoot, antigravityRoot } = roots(t);
  assert.deepEqual(repairInstalledHooks({ grokRoot, antigravityRoot }), []);
  assert.equal(existsSync(join(dir, 'grok')), false);
  assert.equal(existsSync(join(dir, 'agy')), false);
});

test('a fork.15 Grok entry (deleted helper) and an old global Antigravity entry are cleaned up', (t) => {
  const { grokRoot, antigravityRoot } = roots(t);
  mkdirSync(join(grokRoot, 'hooks'), { recursive: true });
  const stale = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '"/usr/bin/node" "/gone/bin/grok-hook.js" stop' }] },
    { hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  writeFileSync(grokHooks.configPath(grokRoot), JSON.stringify(stale));
  mkdirSync(antigravityRoot, { recursive: true });
  writeFileSync(join(antigravityRoot, 'hooks.json'), JSON.stringify({
    clideck: { SessionStart: [{ type: 'command', command: 'exec node /x/codex-hook.js session-start' }] },
    other: { SessionStart: [{ type: 'command', command: 'true' }] },
  }));
  const rewritten = repairInstalledHooks({ grokRoot, antigravityRoot });
  assert.equal(rewritten.length, 2);
  assert.equal(grokHooks.complete(grokRoot), true);
  const grok = readFileSync(grokHooks.configPath(grokRoot), 'utf8');
  assert.doesNotMatch(grok, /grok-hook\.js/);
  assert.match(grok, /echo mine/, 'a hook the user wrote is kept');
  const agy = JSON.parse(readFileSync(join(antigravityRoot, 'hooks.json'), 'utf8'));
  assert.equal(agy.clideck, undefined, 'each launch carries its own hooks now');
  assert.equal(agy.other.SessionStart[0].command, 'true');
  assert.deepEqual(repairInstalledHooks({ grokRoot, antigravityRoot }), [], 'a second start changes nothing');
});

test('hook files with no CliDeck entry are left alone', (t) => {
  const { grokRoot, antigravityRoot } = roots(t);
  mkdirSync(join(grokRoot, 'hooks'), { recursive: true });
  mkdirSync(antigravityRoot, { recursive: true });
  const grokText = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } });
  const agyText = JSON.stringify({ other: { SessionStart: [] } });
  writeFileSync(grokHooks.configPath(grokRoot), grokText);
  writeFileSync(join(antigravityRoot, 'hooks.json'), agyText);
  assert.deepEqual(repairInstalledHooks({ grokRoot, antigravityRoot }), []);
  assert.equal(readFileSync(grokHooks.configPath(grokRoot), 'utf8'), grokText);
  assert.equal(readFileSync(join(antigravityRoot, 'hooks.json'), 'utf8'), agyText);
});

test('engine startup repairs the hooks CliDeck wrote earlier', async (t) => {
  const { dir } = roots(t);
  const home = join(dir, 'home');
  mkdirSync(join(home, '.grok', 'hooks'), { recursive: true });
  const file = join(home, '.grok', 'hooks', 'clideck.json');
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '"/usr/bin/node" "/gone/bin/grok-hook.js" stop' }] }] } }));
  const { main } = require('../../src/server');
  const events = ['SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException', 'unhandledRejection'];
  const before = new Map(events.map((name) => [name, process.listeners(name)]));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let server;
  try {
    ({ server } = await main(['--port', '0', '--data-dir', join(dir, 'data')]));
    assert.equal(grokHooks.complete(join(home, '.grok')), true);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /grok-hook\.js/);
  } finally {
    process.env.HOME = oldHome;
    await server?.close();
    for (const name of events) for (const listener of process.listeners(name)) {
      if (!before.get(name).includes(listener)) process.removeListener(name, listener);
    }
  }
});
