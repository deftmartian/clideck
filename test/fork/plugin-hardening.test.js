const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ConfigStore } = require('../../src/config-store');
const { PluginManager } = require('../../src/plugin-manager');
const { PluginHttp, readJson } = require('../../src/plugin-http');

const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

function writePlugin(root, id, server = '', extra = {}) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id, name: id, version: '1.0.0', apiVersion: 1, description: 'Test plugin.',
    commands: [{ name: 'run', description: 'Run.', usage: `${id}/run` }], ...extra,
  };
  writeFileSync(join(dir, 'clideck-plugin.json'), JSON.stringify(manifest));
  if (server) writeFileSync(join(dir, 'server.js'), server);
  return dir;
}

async function managerFor(t, setup) {
  const dataDir = tempDir('clideck-hardening-data-');
  const bundledDir = tempDir('clideck-hardening-bundled-');
  const pluginsDir = join(dataDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  const catalogDir = join(dataDir, 'catalog');
  mkdirSync(catalogDir, { recursive: true });
  setup({ bundledDir, pluginsDir, catalogDir });
  const configStore = new ConfigStore({ dataDir });
  const manager = new PluginManager({ dataDir, bundledDir, catalogDir, configStore, log: () => {} });
  t.after(() => { manager.close(); for (const dir of [dataDir, bundledDir]) rmSync(dir, { recursive: true, force: true }); });
  await manager.start();
  return { manager, dataDir, configStore };
}

const okServer = 'exports.activate = (api) => { api.registerCommand("run", async () => "ok"); };';

test('refresh retries a plugin that failed to load once it is repaired', async (t) => {
  let dir;
  const { manager } = await managerFor(t, ({ pluginsDir }) => {
    dir = writePlugin(pluginsDir, 'fixable-tool', 'exports.activate = () => { throw new Error("broken"); };');
  });
  assert.equal(manager.snapshot().find((p) => p.id === 'fixable-tool').status, 'failed');
  writeFileSync(join(dir, 'server.js'), okServer);
  await manager.refresh();
  assert.equal(manager.snapshot().find((p) => p.id === 'fixable-tool').status, 'ready');
  assert.equal((await manager.runCommand('fixable-tool', 'run')).stdout, 'ok');
});

test('refresh reads an edited manifest again', async (t) => {
  let dir;
  const { manager } = await managerFor(t, ({ pluginsDir }) => { dir = writePlugin(pluginsDir, 'edited-tool', okServer); });
  assert.equal(manager.snapshot().find((p) => p.id === 'edited-tool').description, 'Test plugin.');
  writePlugin(join(dir, '..'), 'edited-tool', okServer, { description: 'Edited.' });
  const later = new Date(Date.now() + 5000);
  utimesSync(join(dir, 'clideck-plugin.json'), later, later);
  await manager.refresh();
  assert.equal(manager.snapshot().find((p) => p.id === 'edited-tool').description, 'Edited.');
});

test('a non-numeric command timeout uses the default and a throwing postMessage leaves nothing behind', async (t) => {
  const { manager } = await managerFor(t, ({ bundledDir }) => {
    writePlugin(bundledDir, 'slow-tool', 'exports.activate = (api) => { api.registerCommand("run", async () => { await new Promise((r) => setTimeout(r, 150)); return "done"; }); };');
  });
  for (const timeoutMs of ['abc', NaN, {}, -5, Infinity]) {
    assert.equal((await manager.runCommand('slow-tool', 'run', { timeoutMs })).stdout, 'done', `timeoutMs ${String(timeoutMs)}`);
  }
  const record = manager.records.get('slow-tool');
  const post = record.worker.postMessage.bind(record.worker);
  record.worker.postMessage = () => { throw new Error('cannot clone'); };
  await assert.rejects(manager.runCommand('slow-tool', 'run', {}), /cannot clone/);
  assert.equal(record.pending.size, 0, 'the pending entry is removed');
  record.worker.postMessage = post;
});

const bundledDirOf = (manager) => manager.bundledDir;

test('assetPath answers null, not a throw, for a plugin with no public folder or a hostile path', async (t) => {
  const { manager } = await managerFor(t, ({ bundledDir }) => {
    writePlugin(bundledDir, 'bare-tool', okServer);
    writeFileSync(join(bundledDir, 'bare-tool', 'client.js'), 'export function activate() {}');
  });
  assert.equal(manager.assetPath('bare-tool', 'public/app.js'), null);
  assert.equal(manager.assetPath('bare-tool', 'public//etc/passwd'), null);
  mkdirSync(join(bundledDirOf(manager), 'bare-tool', 'public', 'a'), { recursive: true });
  writeFileSync(join(bundledDirOf(manager), 'bare-tool', 'public', 'a', 'b.js'), '1');
  assert.ok(manager.assetPath('bare-tool', 'public/a/b.js'));
  assert.equal(manager.assetPath('bare-tool', 'public/a//b.js'), null, 'an empty path segment is refused');
  assert.equal(manager.assetPath('bare-tool', 'public/../server.js'), null);
  assert.ok(manager.assetPath('bare-tool', 'client.js'));
});

test('toggling or configuring a plugin while config recovery holds writes reports the error and changes nothing', async (t) => {
  const { manager, dataDir } = await managerFor(t, ({ bundledDir }) => {
    writePlugin(bundledDir, 'held-tool', okServer, { settings: [{ key: 'mode', label: 'Mode', type: 'text', default: 'a' }] });
  });
  writeFileSync(join(dataDir, 'config.json'), '{ not json');
  const held = new ConfigStore({ dataDir });
  assert.ok(held.recoveryStatus(), 'the fixture holds recovery');
  manager.configStore = held;
  await assert.rejects(manager.setEnabled('held-tool', false), /config\.json/);
  assert.equal(manager.records.get('held-tool').enabled, true, 'memory still matches the saved state');
  assert.equal(manager.snapshot().find((p) => p.id === 'held-tool').status, 'ready');
  assert.equal(manager.records.get('held-tool').settings.mode, 'a');
  await assert.rejects(manager.updateSettings('held-tool', { mode: 'b' }), /config\.json/);
  assert.equal(manager.records.get('held-tool').settings.mode, 'a', 'a refused save does not change the live setting');
});

test('refresh leaves an unchanged ready plugin running, and a held config does not break the shipped-plugin fallback', async (t) => {
  let userDir;
  const { manager, dataDir } = await managerFor(t, ({ bundledDir, pluginsDir, catalogDir }) => {
    writePlugin(bundledDir, 'steady-tool', okServer);
    writePlugin(catalogDir, 'fallback-tool', okServer);
    userDir = writePlugin(pluginsDir, 'fallback-tool', okServer);
  });
  const worker = manager.records.get('steady-tool').worker;
  await manager.refresh();
  assert.equal(manager.records.get('steady-tool').worker, worker, 'an unchanged plugin is not restarted');
  assert.equal(manager.records.get('fallback-tool').source, 'user');
  rmSync(userDir, { recursive: true, force: true });
  writeFileSync(join(dataDir, 'config.json'), '{ not json');
  manager.configStore = new ConfigStore({ dataDir });
  await manager.refresh();
  const record = manager.records.get('fallback-tool');
  assert.equal(record.source, 'bundled');
  assert.equal(record.enabled, false, 'the shipped copy comes back switched off even if the write is refused');
});

function fakeResponse() {
  const response = { status: 0, body: '' };
  response.writeHead = (status) => { response.status = status; };
  response.end = (body) => { response.body = body || ''; };
  return response;
}

test('the plugin HTTP gate refuses a cross-site browser and a non-loopback peer', () => {
  const gate = new PluginHttp({ host: '127.0.0.1', manager: {}, persistence: {}, sessions: {} });
  const call = (headers, remoteAddress = '127.0.0.1') => {
    const response = fakeResponse();
    const allowed = gate.allowed({ socket: { remoteAddress }, headers: { host: '127.0.0.1:4000', ...headers } }, response);
    return { allowed, status: response.status, body: response.body };
  };
  assert.equal(call({}).allowed, true);
  assert.equal(call({ origin: 'http://127.0.0.1:4000' }).allowed, true);
  const foreignOrigin = call({ origin: 'https://evil.example' });
  assert.deepEqual([foreignOrigin.allowed, foreignOrigin.status], [false, 403]);
  assert.match(foreignOrigin.body, /origin_forbidden/);
  const crossSite = call({ 'sec-fetch-site': 'cross-site' });
  assert.deepEqual([crossSite.allowed, crossSite.status], [false, 403]);
  assert.equal(call({ 'sec-fetch-site': 'same-origin' }).allowed, true);
  const remote = call({}, '192.0.2.10');
  assert.deepEqual([remote.allowed, remote.status], [false, 403]);
  assert.match(remote.body, /local_only/);
});

test('plugin HTTP stops reading a request body once it passes the limit', async (t) => {
  let closedEarly = false;
  const server = http.createServer(async (req, res) => {
    req.on('close', () => { closedEarly = true; });
    await readJson(req, 1000).catch(() => {});
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => {
    const request = http.request({ port: server.address().port, host: '127.0.0.1', method: 'POST' }, resolve);
    request.on('error', resolve);
    request.write('x'.repeat(5000));
    setTimeout(() => { request.destroy(); resolve(); }, 300);
  });
  assert.equal(closedEarly, true);
});
