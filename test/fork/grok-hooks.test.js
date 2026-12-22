const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { dirname, join } = require('path');
const grokHooks = require('../../src/fork/grok-hooks');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clideck-grok-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const helperPath = join(root, 'codex-hook.js');
  writeFileSync(helperPath, '#!/usr/bin/env node\n');
  return { root, helperPath };
}

const read = (root) => JSON.parse(readFileSync(grokHooks.configPath(root), 'utf8'));

test('install points every event at the shared helper with its route and keeps unrelated hooks', (t) => {
  const { root, helperPath } = fixture(t);
  const path = grokHooks.configPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'third-party-stop' }] }],
      CustomEvent: [{ hooks: [{ type: 'command', command: 'third-party-custom' }] }],
    },
  }));

  assert.equal(grokHooks.complete(root), false);
  const installed = grokHooks.install(root, { nodePath: '/usr/bin/node', helperPath });
  assert.equal(installed.success, true);
  assert.match(installed.message, /Added CliDeck hooks to /);
  assert.equal(grokHooks.complete(root), false, 'a missing node binary is not a working hook');

  const saved = read(root);
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'third-party-stop');
  assert.equal(saved.hooks.CustomEvent[0].hooks[0].command, 'third-party-custom');
  assert.equal(saved.hooks.Stop[1].hooks[0].command, `"/usr/bin/node" "${helperPath.replace(/\\/g, '/')}" stop grok`);
  assert.equal(saved.hooks.PreToolUse[0].hooks[0].timeout, 5);
  assert.equal(saved.hooks.Notification[0].matcher, 'idle_prompt');
});

test('installing twice is a no-op and a partial configuration is repaired', (t) => {
  const { root, helperPath } = fixture(t);
  grokHooks.install(root, { helperPath });
  assert.equal(grokHooks.complete(root), true);
  assert.equal(grokHooks.install(root, { helperPath }).message, 'Already configured');
  const settings = read(root);
  delete settings.hooks.SessionStart;
  writeFileSync(grokHooks.configPath(root), JSON.stringify(settings));
  assert.equal(grokHooks.complete(root), false);
  grokHooks.install(root, { helperPath });
  assert.equal(grokHooks.complete(root), true);
});

test('reinstalling replaces CliDeck entries but keeps unrelated hooks sharing an entry', (t) => {
  const { root, helperPath } = fixture(t);
  grokHooks.install(root, { helperPath });
  const settings = read(root);
  settings.hooks.Stop[0].hooks.push({ type: 'command', command: 'keep-this-hook' });
  writeFileSync(grokHooks.configPath(root), JSON.stringify(settings));
  grokHooks.install(root, { helperPath, nodePath: '/other/node' });
  const stops = read(root).hooks.Stop;
  assert.deepEqual(stops[0].hooks, [{ type: 'command', command: 'keep-this-hook' }]);
  assert.equal(stops.length, 2);
  assert.match(stops[1].hooks[0].command, /^"\/other\/node" /);
});

test('an earlier fork release hooks (own helper and port) are not complete and are replaced on install', (t) => {
  const { root, helperPath } = fixture(t);
  const legacy = join(root, 'grok-hook.js');
  writeFileSync(legacy, '');
  const old = Object.fromEntries(['UserPromptSubmit', 'Stop', 'StopFailure', 'StopCancelled', 'SessionStart', 'SessionEnd', 'Notification', 'PreToolUse']
    .map((event) => [event, [{ ...(event === 'Notification' ? { matcher: 'idle_prompt' } : {}),
      hooks: [{ type: 'command', command: `"${process.execPath}" "${legacy}" 4000 stop`, timeout: 5 }] }]]));
  mkdirSync(dirname(grokHooks.configPath(root)), { recursive: true });
  writeFileSync(grokHooks.configPath(root), JSON.stringify({ hooks: old }));
  assert.equal(grokHooks.complete(root), false);
  grokHooks.install(root, { helperPath });
  assert.equal(grokHooks.complete(root), true);
  assert.equal(JSON.stringify(read(root)).includes('grok-hook.js'), false);
  assert.equal(read(root).hooks.Stop.length, 1);
});

test('complete() checks the route after the helper path and install writes atomically with 0600', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clideck-grok-suffix-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trickyDir = join(root, 'my stop dir');
  mkdirSync(trickyDir, { recursive: true });
  const trickyHelper = join(trickyDir, 'codex-hook.js');
  writeFileSync(trickyHelper, '#!/usr/bin/env node\n');

  grokHooks.install(root, { helperPath: trickyHelper });
  const path = grokHooks.configPath(root);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.endsWith('.tmp')), []);
  assert.equal(grokHooks.complete(root), true);

  // "stop" inside the path must not satisfy the Stop route, and a stray port argument is not the new form.
  const settings = read(root);
  settings.hooks.Stop[0].hooks[0].command = `"${process.execPath}" "${trickyHelper}" wrong-route`;
  writeFileSync(path, JSON.stringify(settings));
  assert.equal(grokHooks.complete(root), false);
  settings.hooks.Stop[0].hooks[0].command = `"${process.execPath}" "${trickyHelper}" 4000 stop`;
  writeFileSync(path, JSON.stringify(settings));
  assert.equal(grokHooks.complete(root), false);
});

test('a malformed hooks file is reported, not overwritten', (t) => {
  const { root, helperPath } = fixture(t);
  mkdirSync(dirname(grokHooks.configPath(root)), { recursive: true });
  writeFileSync(grokHooks.configPath(root), '{"hooks": []}');
  const result = grokHooks.install(root, { helperPath });
  assert.equal(result.success, false);
  assert.equal(readFileSync(grokHooks.configPath(root), 'utf8'), '{"hooks": []}');
  assert.equal(existsSync(`${grokHooks.configPath(root)}.tmp`), false);
});
