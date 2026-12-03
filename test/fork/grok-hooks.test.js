const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { dirname, join } = require('path');
const grokHooks = require('../../src/fork/grok-hooks');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'clideck-grok-hooks-'));
  const helperPath = join(root, 'grok-hook.js');
  writeFileSync(helperPath, '#!/usr/bin/env node\n');
  return { root, helperPath };
}

test('Grok hook lifecycle preserves unrelated hooks and detects port drift', t => {
  const { root, helperPath } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = grokHooks.configPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'third-party-stop' }] }],
      CustomEvent: [{ hooks: [{ type: 'command', command: 'third-party-custom' }] }],
    },
  }));

  assert.equal(grokHooks.hasAny(root), false);
  const installed = grokHooks.install(root, 4000, { nodePath: '/usr/bin/node', helperPath });
  assert.equal(installed.success, true);
  assert.match(installed.message, /Added CliDeck hooks to /);
  assert.equal(grokHooks.healthy(root, 4000), true);
  assert.equal(grokHooks.healthy(root, 4100), false);
  assert.equal(grokHooks.hasAny(root), true);

  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'third-party-stop');
  assert.equal(saved.hooks.CustomEvent[0].hooks[0].command, 'third-party-custom');
  assert.equal(saved.hooks.PreToolUse[0].hooks[0].timeout, 5);

  grokHooks.remove(root);
  const cleaned = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(cleaned.hooks.Stop, [{ hooks: [{ type: 'command', command: 'third-party-stop' }] }]);
  assert.deepEqual(cleaned.hooks.CustomEvent, [{ hooks: [{ type: 'command', command: 'third-party-custom' }] }]);
});

test('Grok hook removal deletes a CliDeck-only file', t => {
  const { root, helperPath } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  grokHooks.install(root, 4000, { helperPath });
  const path = grokHooks.configPath(root);
  assert.equal(existsSync(path), true);
  grokHooks.remove(root);
  assert.equal(existsSync(path), false);
});

test('partial Grok hook configuration is repaired before launch', t => {
 const {root,helperPath}=fixture();t.after(()=>rmSync(root,{recursive:true,force:true}));
 grokHooks.install(root,4000,{helperPath});assert.equal(grokHooks.complete(root),true);
 const path=grokHooks.configPath(root);const settings=JSON.parse(readFileSync(path,'utf8'));delete settings.hooks.SessionStart;writeFileSync(path,JSON.stringify(settings));
 assert.equal(grokHooks.hasAny(root),true);assert.equal(grokHooks.complete(root),false);
 grokHooks.install(root,4000,{helperPath});assert.equal(grokHooks.complete(root),true);
});

test('Grok setup and removal preserve unrelated hooks sharing an entry', t => {
 const {root,helperPath}=fixture();t.after(()=>rmSync(root,{recursive:true,force:true}));
 grokHooks.install(root,4000,{helperPath});const path=grokHooks.configPath(root);
 const settings=JSON.parse(readFileSync(path,'utf8'));settings.hooks.Stop[0].hooks.push({type:'command',command:'keep-this-hook'});writeFileSync(path,JSON.stringify(settings));
 grokHooks.install(root,4001,{helperPath});grokHooks.remove(root);
 assert.deepEqual(JSON.parse(readFileSync(path,'utf8')).hooks.Stop,[{hooks:[{type:'command',command:'keep-this-hook'}]}]);
});

test('Grok complete() checks suffix args after grok-hook.js, install writes atomically with 0600, and remove scans all hook keys', t => {
 const root = mkdtempSync(join(tmpdir(), 'clideck-grok-suffix-'));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const trickyDir = join(root, 'my stop dir');
 mkdirSync(trickyDir, { recursive: true });
 const trickyHelper = join(trickyDir, 'grok-hook.js');
 writeFileSync(trickyHelper, '#!/usr/bin/env node\n');

 grokHooks.install(root, 4000, { helperPath: trickyHelper });
 const path = grokHooks.configPath(root);
 assert.equal(statSync(path).mode & 0o777, 0o600);
 assert.deepEqual(readdirSync(dirname(path)).filter(name => name.endsWith('.tmp')), []);
 assert.equal(grokHooks.complete(root), true);

 // Replace Stop's suffix route with a wrong route; "stop" inside the path must not fool complete().
 const settings = JSON.parse(readFileSync(path, 'utf8'));
 settings.hooks.Stop[0].hooks[0].command = `"${process.execPath}" "${trickyHelper}" 4000 wrong-route`;
 writeFileSync(path, JSON.stringify(settings));
 assert.equal(grokHooks.complete(root), false);

 // remove() cleans CliDeck hooks from unknown/legacy event keys too, matching hasAny().
 settings.hooks.LegacyEvent = [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${trickyHelper}" 4000 legacy` }] }];
 writeFileSync(path, JSON.stringify(settings));
 assert.equal(grokHooks.hasAny(root), true);
 grokHooks.remove(root);
 assert.equal(grokHooks.hasAny(root), false);
 assert.equal(existsSync(path), false);
});
