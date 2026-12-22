// Browser lane — side shells on real transport slots. The agent terminal and two side shells sit in three groups on
// one socket (main + two side slots); typing into each lands in that pane only. Then the layout and the shells
// survive a dropped socket and an engine restart.
import { browserType, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed, waitUntil } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'clideck-side-shells-'));
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server = new HeadlessServer({ port: 0, dataDir: dir, cwd: dir, requireProtocol: true });
let browser;
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const port = server.port;
  // The agent echoes what it receives, marked, so its pane is recognisable.
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('AGENT READY\\r\\n');process.stdin.on('data',d=>process.stdout.write('AGENT<'+d+'>'))";
  const agent = server.startSession({ provider: { id: 'fixture-agent', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: dir, name: 'Agent', cols: 80, rows: 24, port }, true);
  const agentInput = [];
  const write = agent.terminal.write.bind(agent.terminal);
  agent.terminal.write = (data) => { agentInput.push(data); write(data); };

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  // The tab groups' width cap counts the Files dock; these lanes are about groups, so the dock starts collapsed.
  await page.addInitScript(() => { try { localStorage.setItem('clideck.filesDock.open', '0'); } catch { /* a sandboxed preview frame has no storage */ } });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  let sockets = 0; page.on('websocket', () => { sockets++; });
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${agent.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('#term-panel .xterm-screen'));

  const layout = () => page.evaluate(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => [...s.querySelectorAll('.cd-tab')].map((t) => t.textContent.trim()).join(',')).join(' | '));
  const tab = (name) => page.locator('.cd-tab', { hasText: name });
  const menu = async (name, row) => { await tab(name).first().click({ button: 'right' }); await page.getByRole('menuitem', { name: row, exact: true }).click(); };
  const paneText = (label) => page.evaluate((l) => document.querySelector(`.side-term[aria-label="${l}"] .xterm-rows`)?.textContent || '', label);
  const focusedPane = (label) => page.evaluate((l) => document.activeElement?.closest('.side-term')?.getAttribute('aria-label') === l, label);
  const typeInto = async (label, text) => {
    const box = await page.locator(`.side-term[aria-label="${label}"] .xterm-screen`).boundingBox();
    await page.mouse.click(box.x + 30, box.y + 10);
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  const waitText = (label, text) => page.waitForFunction(([l, t]) => (document.querySelector(`.side-term[aria-label="${l}"] .xterm-rows`)?.textContent || '').includes(t), [label, text], { timeout: 10000 });
  const hasText = async (label, text) => (await paneText(label)).includes(text);
  // Right after a reconnect the page re-attaches and re-focuses its terminals for a moment, and keys typed in that
  // window are lost. The command is idempotent, so send it again until its output is observed.
  const typeUntilSeen = (label, text, expected) => waitUntil(async () => { await typeInto(label, text); return hasText(label, expected) || (await page.waitForFunction(([l, t]) => (document.querySelector(`.side-term[aria-label="${l}"] .xterm-rows`)?.textContent || '').includes(t), [label, expected], { timeout: 1500 }).then(() => true, () => false)); }, { timeout: 15000, interval: 50, label: `${expected} in ${label}` });

  // A session with nothing open beside its terminal has no tab strip, so the header button is the visible way in.
  assert.equal(await page.locator('#pane-tabs').isHidden(), true, 'a bare session shows no tab strip');
  const shellButton = page.locator('#th-side-shell');
  assert.equal(await shellButton.isVisible(), true, 'the header offers a side shell anyway');
  assert.equal(await shellButton.getAttribute('aria-disabled'), 'false');
  // Header buttons sit side by side: none overlaps its neighbour and none is narrower than its own content.
  const header = await page.evaluate(() => [...document.querySelectorAll('.th-actions > button')].filter((b) => b.offsetParent).map((b) => {
    const r = b.getBoundingClientRect(); return { id: b.id || b.getAttribute('aria-label'), left: r.left, right: r.right, overflow: b.scrollWidth > b.clientWidth + 1 };
  }));
  for (let i = 1; i < header.length; i++) assert.ok(header[i].left >= header[i - 1].right - 0.5, `header buttons overlap: ${header[i - 1].id} / ${header[i].id}`);
  assert.deepEqual(header.filter((b) => b.overflow).map((b) => b.id), [], 'no header button spills past its own width');

  // Open two side shells (header button, then the Terminal tab menu) and spread them over three groups.
  await shellButton.click();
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
  const socket = [...server.forkTransport.clients][0];
  const slotsNow2 = (ws) => server.forkTransport.stream._slotsOf(ws).map((state) => [state.slot, state.sessionId]).filter(([, id]) => id);
  const slotsNow = () => slotsNow2(socket);
  await waitUntil(() => slotsNow().length === 3, { label: 'three subscribed slots on the one socket' });
  const slots = slotsNow();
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
  await waitUntil(() => agentInput.slice(before).join('').includes('agent-only'), { timeout: 3000, label: 'the agent terminal to receive its keys' });
  assert.ok(agentInput.slice(before).join('').includes('agent-only'), 'the agent terminal gets its own keys');
  assert.ok(!agentInput.join('').includes('one-$') && !agentInput.join('').includes('two-$'), 'keys typed in side shells never reach the agent');
  assert.ok(!(await paneText('Shell 1')).includes('AGENT<') && !(await paneText('Shell 2')).includes('AGENT<'), 'agent output never lands in a side shell');

  // The other two ways in: the shortcut, and the sidebar session menu. Four is the cap, and every entry point knows it.
  await page.locator('#term-panel .xterm-screen').click();
  await page.keyboard.press('Control+Alt+Backquote');
  await tab('Shell 3').waitFor();
  const rowMenu = async () => { await page.locator(`.row[data-id="${agent.id}"] .r-menu-btn`).click(); await page.getByRole('menuitem').first().waitFor(); };
  await rowMenu();
  await page.getByRole('menuitem', { name: 'Open a side shell', exact: true }).click();
  await tab('Shell 4').waitFor();
  await page.waitForFunction(() => document.getElementById('th-side-shell')?.getAttribute('aria-disabled') === 'true', {}, { timeout: 5000 });
  await rowMenu();
  assert.equal(await page.getByRole('menuitem', { name: 'Open a side shell', exact: true }).count(), 0, 'at the cap the session menu drops the row');
  await page.keyboard.press('Escape');
  assert.equal(server.persistence.list().filter((entry) => entry.sideOf === agent.id).length, 4);
  // Close the two extra shells again, so the rest of the lane works with two.
  // A shell still printing its first prompt counts as busy, and closing a busy one asks first: say yes here.
  const accept = (dialog) => dialog.accept(); page.on('dialog', accept);
  for (const name of ['Shell 4', 'Shell 3']) { await tab(name).first().locator('.cd-tab-x').click(); await tab(name).waitFor({ state: 'detached' }); }
  page.off('dialog', accept);
  await page.waitForFunction(() => document.getElementById('th-side-shell')?.getAttribute('aria-disabled') === 'false', {}, { timeout: 5000 });
  await waitUntil(() => server.persistence.list().filter((entry) => entry.sideOf === agent.id).length === 2, { label: 'the engine to close both shells' });
  assert.equal(server.persistence.list().filter((entry) => entry.sideOf === agent.id).length, 2, 'the engine closed both');
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2');

  // A file dropped on a side shell is not a terminal drop: nothing is uploaded into the agent's draft.
  const posts = []; const onRequest = (r) => { if (r.method() === 'POST') posts.push(r.url()); }; page.on('request', onRequest);
  await page.evaluate(() => {
    const body = document.querySelector('.side-term[aria-label="Shell 1"] .xterm-screen'), r = body.getBoundingClientRect();
    const dt = new DataTransfer(); dt.items.add(new File(['x'], 'dropped.png', { type: 'image/png' }));
    const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + 20 };
    for (const type of ['dragenter', 'dragover', 'drop']) body.dispatchEvent(new DragEvent(type, at));
  });
  await page.locator('.toast', { hasText: 'Not attached' }).waitFor({ timeout: 3000 });
  await settle(400);   // a negative check: give a request the page should NOT send time to appear
  page.off('request', onRequest);
  assert.deepEqual(posts, [], 'nothing was uploaded or staged for the agent');
  assert.equal(await page.locator('#drop-zone.show, .drop-zone.show').count(), 0, 'the drop veil is gone');

  // A dropped socket: every slot resumes, and the shells keep working.
  const socketsBefore = sockets;
  for (const client of server.clients) client.close();
  await waitUntil(() => sockets > socketsBefore, { timeout: 15000, label: 'the client to open a new socket after the drop' });
  assert.ok(sockets > socketsBefore, 'client opened a new socket after drop');
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ timeout: 15000 });
  await waitUntil(() => { const fresh = [...server.forkTransport.clients].at(-1); return fresh && fresh !== socket && server.forkTransport.stream._slotsOf(fresh).filter((state) => state.sessionId && state.phase === 'streaming').length === 3; }, { label: 'all three slots to be streaming again on the new socket' });
  await waitUntil(async () => (await layout()) === 'Terminal | Shell 1 | Shell 2', { label: 'the layout to survive the reconnect' });
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2', 'a reconnect keeps the layout');
  await waitText('Shell 1', 'one-42');   // the replayed history proves the pane is attached again before anything is typed
  await typeUntilSeen('Shell 1', 'echo again-$((6*7))', 'again-42');

  // An engine restart on the same port: side shells resume with their owner and land back in their tabs.
  const socketsBeforeRestart = sockets;
  await server.close();
  server = new HeadlessServer({ port, dataDir: dir, cwd: dir, requireProtocol: true });
  await server.listen();
  const resumed = server.resumeShellsOnStart();
  assert.ok(shells.length === 2 && shells.every((entry) => resumed.includes(entry.id)), 'both side shells resume');
  await waitUntil(() => sockets > socketsBeforeRestart, { timeout: 15000, label: 'the client to reconnect after the engine restart' });
  assert.ok(sockets > socketsBeforeRestart, 'client reconnected after engine restart');
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.side-term-paused') && document.querySelectorAll('#pane-body > .cd-group-strip').length === 3, {}, { timeout: 15000 });
  assert.equal(await layout(), 'Terminal | Shell 1 | Shell 2', 'the layout survives an engine restart');
  await typeUntilSeen('Shell 2', 'echo back-$((9*9))', 'back-81');

  // The agent comes back dormant after an engine restart: no way in offers a side shell for it.
  assert.equal(await page.locator('#th-side-shell').isHidden(), true, 'a dormant session has no header button');
  await page.locator(`.row[data-id="${agent.id}"] .r-menu-btn`).click(); await page.getByRole('menuitem').first().waitFor();
  assert.equal(await page.getByRole('menuitem', { name: 'Open a side shell', exact: true }).count(), 0, 'nor a session-menu row');
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS ${browserType.name()}: header button in a bare session, agent + two side shells on three slots of one socket, isolated input and output, shortcut and session menu up to the cap, survive a reconnect and an engine restart, nothing offered for a dormant session`);
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
