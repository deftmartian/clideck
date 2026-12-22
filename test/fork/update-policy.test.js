'use strict';
// Fork: package.json says clideckUpdatePolicy "local", so no control message or direct installer call may run npm,
// and the notice tells the maintainer to rebase onto upstream (replaces updates.test.js and updates-it.mjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createUpdateInstaller } = require('../../src/update-install');
const { Updates } = require('../../src/updates');

function localRoot(t, policy = 'local') {
  const root = mkdtempSync(join(tmpdir(), 'clideck-update-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'clideck', version: '1.0.0', clideckUpdatePolicy: policy }));
  return root;
}

test('the shipped package declares the local update policy', () => {
  assert.equal(require('../../package.json').clideckUpdatePolicy, 'local');
});

test('under the local policy the installer offers nothing and never runs npm', async (t) => {
  const calls = [];
  const installer = createUpdateInstaller({ root: localRoot(t), run: async (...args) => { calls.push(args); return ''; }, findNpm: () => '/bin/npm', distribution: 'npm' });
  const capability = await installer.capability();
  assert.equal(capability.canInstall, false);
  assert.match(capability.instruction, /Upstream CliDeck released a newer version.*rebase/);
  await assert.rejects(installer.install('9.9.9'), /Upstream CliDeck released/);
  assert.deepEqual(calls, [], 'npm was never started');
});

test('an available upstream release shows the notice and the install control does nothing', async (t) => {
  const calls = [];
  const installer = createUpdateInstaller({ root: localRoot(t), run: async (...args) => { calls.push(args); return ''; }, findNpm: () => '/bin/npm', distribution: 'npm' });
  const updates = new Updates({ currentVersion: '1.0.0', upstreamVersion: '1.0.0', installer, offline: () => false, schedule: () => null,
    check: async () => ({ state: 'available', latestVersion: '9.9.9' }) });
  const state = await updates.check();
  assert.equal(state.state, 'available');
  assert.equal(state.canInstall, false);
  assert.match(state.instruction, /Upstream CliDeck released a newer version/);
  const after = await updates.install();
  assert.equal(after.state, 'available', 'the install request changed nothing');
  assert.deepEqual(calls, []);
  await updates.close();
});
