const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../../src/server');

test('recovering a config raises a notice that names the kept copy', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-recover-notice-'));
  writeFileSync(join(dataDir, 'config.json'), '{broken');
  const server = new HeadlessServer({ port: 0, dataDir });
  const warn = console.warn;
  const logged = [];
  console.warn = (line) => logged.push(line);
  t.after(async () => { console.warn = warn; await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const { httpUrl } = await server.listen();
  const response = await fetch(`${httpUrl}/api/config/recover`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const body = await response.json();
  assert.equal(body.recovered, true);
  const notices = server.notifications.snapshot().notices;
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes(body.preserved));
  assert.ok(logged.some((line) => line.includes(body.preserved)));
});
