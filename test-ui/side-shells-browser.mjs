// Browser lane — side shells on real transport slots. The agent terminal and two side shells sit in three groups on
// one socket (main + two side slots); typing into each lands in that pane only. Then the layout and the shells
// survive a dropped socket and an engine restart.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const { HeadlessServer } = require(process.env.CLIDECK_PACKAGE_ROOT ? join(process.env.CLIDECK_PACKAGE_ROOT, 'src/server') : '../src/server');
const dir = mkdtempSync(join(tmpdir(), 'clideck-side-shells-'));
const settle = (ms = 500) => new Promise((resolve) => setTimeout(resolve, ms));
let server = new HeadlessServer({ port: 0, dataDir: dir, cwd: dir, requireProtocol: true });
let browser;
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const port = server.port;
  // The agent echoes what it receives, marked, so its pane is recognisable.
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('AGENT READY\\r\\n');process.stdin.on('data',d=>process.stdout.write('AGENT<'+d+'>'))";
  const agent = server.startSession({ provider: { id: 'fixture-agent', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: dir, name: 'Agent', cols: 80, rows: 24, port }, true);
  const agentInput = [];
  const write = agent.terminal.write.bind(agent.terminal);
  agent.terminal.write = (data) => { agentInput.push(data); write(data); };

  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox'] } : {}) });
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  let sockets = 0; page.on('websocket', () => { sockets++; });
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${agent.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('#term-panel .xterm-screen'));
  await settle();

  const layout = () => page.evaluate(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => [...s.querySelectorAll('.cd-tab')].map((t) => t.textContent.trim()).join(',')).join(' | '));
  const tab = (name) => page.locator('.cd-tab', { hasText: name });
  const menu = async (name, row) => { await tab(name).first().click({ button: 'right' }); await page.getByRole('menuitem', { name: row, exact: true }).click(); };
  const paneText = (label) => page.evaluate((l) => document.querySelector(`.side-term[aria-label="${l}"] .xterm-rows`)?.textContent || '', label);
  const typeInto = async (label, text) => {
    const box = await page.locator(`.side-term[aria-label="${label}"] .xterm-screen`).boundingBox();
    await page.mouse.click(box.x + 30, box.y + 10);
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  const waitText = (label, text) => page.waitForFunction(([l, t]) => (document.querySelector(`.side-term[aria-label="${l}"] .xterm-rows`)?.textContent || '').includes(t), [label, text], { timeout: 10000 });

  // Open two side shells (shortcut, then the Terminal tab menu) and spread them over three groups.
  await page.locator('#term-panel .xterm-screen').click();
  await page.keyboard.press('Control+Alt+Backquote');
  await tab('Shell 1').waitFor();
  await page.waitForFunction(() => document.querySelector('.side-term[aria-label="Shell 1"] .xterm-screen'));
  assert.equal(await layout(), 'Terminal | Shell 1', 'the first side shell opens beside the terminal');
  await menu('Terminal', 'Open a side shell');
  await tab('Shell 2').waitFor();
  await menu('Shell 2', 'Move to new group');
  await tab('Shell 1').click();
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 3);
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2');
  const rowIds = await page.evaluate(() => [...document.querySelectorAll('#list .row')].map((r) => r.dataset.id));
  assert.deepEqual(rowIds, [agent.id], 'side shells are not sidebar sessions');
  await settle(800);
  const socket = [...server.forkTransport.clients][0];
  const slots = server.forkTransport.stream._slotsOf(socket).map((state) => [state.slot, state.sessionId]).filter(([, id]) => id);
  const shells = server.persistence.list().filter((entry) => entry.sideOf === agent.id);
  assert.equal(shells.length, 2);
  assert.deepEqual(new Set(slots.map(([, id]) => id)), new Set([agent.id, ...shells.map((entry) => entry.id)]), 'main plus two side slots on one socket');
  assert.equal(slots.filter(([slot]) => slot === 'main')[0][1], agent.id);

  // Type into each: the output lands in that pane only.
  await typeInto('Shell 1', 'echo one-$((40+2))');
  await waitText('Shell 1', 'one-42');
  await typeInto('Shell 2', 'echo two-$((50+5))');
  await waitText('Shell 2', 'two-55');
  assert.ok(!(await paneText('Shell 2')).includes('one-42') && !(await paneText('Shell 1')).includes('two-55'), 'no cross-talk between the shells');
  const termBox = await page.locator('#term-panel .xterm-screen').boundingBox();
  await page.mouse.click(termBox.x + 30, termBox.y + 10);
  const before = agentInput.length;
  await page.keyboard.type('agent-only');
  const deadline = Date.now() + 3000;
  while (!agentInput.slice(before).join('').includes('agent-only') && Date.now() < deadline) await settle(25);
  assert.ok(agentInput.slice(before).join('').includes('agent-only'), 'the agent terminal gets its own keys');
  assert.ok(!agentInput.join('').includes('one-$') && !agentInput.join('').includes('two-$'), 'keys typed in side shells never reach the agent');
  assert.ok(!(await paneText('Shell 1')).includes('AGENT<') && !(await paneText('Shell 2')).includes('AGENT<'), 'agent output never lands in a side shell');

  // A file dropped on a side shell is not a terminal drop: nothing is uploaded into the agent's draft.
  const posts = []; const onRequest = (r) => { if (r.method() === 'POST') posts.push(r.url()); }; page.on('request', onRequest);
  await page.evaluate(() => {
    const body = document.querySelector('.side-term[aria-label="Shell 1"] .xterm-screen'), r = body.getBoundingClientRect();
    const dt = new DataTransfer(); dt.items.add(new File(['x'], 'dropped.png', { type: 'image/png' }));
    const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + 20 };
    for (const type of ['dragenter', 'dragover', 'drop']) body.dispatchEvent(new DragEvent(type, at));
  });
  await page.locator('.toast', { hasText: 'Not attached' }).waitFor({ timeout: 3000 });
  await settle(400);
  page.off('request', onRequest);
  assert.deepEqual(posts, [], 'nothing was uploaded or staged for the agent');
  assert.equal(await page.locator('#drop-zone.show, .drop-zone.show').count(), 0, 'the drop veil is gone');

  // A dropped socket: every slot resumes, and the shells keep working.
  const socketsBefore = sockets;
  for (const client of server.clients) client.close();
  const reconnectDeadline = Date.now() + 15000;
  while (sockets === socketsBefore && Date.now() < reconnectDeadline) await settle(50);
  assert.ok(sockets > socketsBefore, 'client opened a new socket after drop');
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ timeout: 15000 });
  await settle(800);
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2', 'a reconnect keeps the layout');
  await typeInto('Shell 1', 'echo again-$((6*7))');
  await waitText('Shell 1', 'again-42');

  // An engine restart on the same port: side shells resume with their owner and land back in their tabs.
  const socketsBeforeRestart = sockets;
  await server.close();
  server = new HeadlessServer({ port, dataDir: dir, cwd: dir, requireProtocol: true });
  await server.listen();
  const resumed = server.resumeShellsOnStart();
  assert.ok(shells.every((entry) => resumed.includes(entry.id)), 'both side shells resume');
  const restartDeadline = Date.now() + 15000;
  while (sockets === socketsBeforeRestart && Date.now() < restartDeadline) await settle(100);
  assert.ok(sockets > socketsBeforeRestart, 'client reconnected after engine restart');
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.side-term-paused') && document.querySelectorAll('#pane-body > .cd-group-strip').length === 3, {}, { timeout: 15000 });
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2', 'the layout survives an engine restart');
  await typeInto('Shell 2', 'echo back-$((9*9))');
  await waitText('Shell 2', 'back-81');

  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS ${browserType.name()}: agent + two side shells on three slots of one socket, isolated input and output, survive a reconnect and an engine restart`);
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
