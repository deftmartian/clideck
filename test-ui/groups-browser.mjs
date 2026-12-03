// Browser lane — tab groups. A group is only a grid column, so: an HTML preview's page keeps running across moves
// (no reload), each move or divider release resizes the agent's PTY at most once, typing reaches the terminal in a
// non-first group, and a phone-width window shows one strip while the saved layout comes back on desktop width.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { chromium, firefox } from 'playwright-core';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const { HeadlessServer } = require(process.env.CLIDECK_PACKAGE_ROOT ? join(process.env.CLIDECK_PACKAGE_ROOT, 'src/server') : '../src/server');
const dir = mkdtempSync(join(tmpdir(), 'clideck-groups-'));
const server = new HeadlessServer({ port: 0, dataDir: dir, cwd: dir, requireProtocol: true });
let browser;
const evidence = process.env.GROUPS_EVIDENCE;   // optional directory for screenshots
const settle = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: dir, name: 'Groups fixture', cols: 80, rows: 24, port: server.port }, true);
  const inputs = [], resizes = [];
  const write = session.terminal.write.bind(session.terminal);
  session.terminal.write = (data) => { inputs.push(data); write(data); };
  const resize = session.resize.bind(session);
  session.resize = (cols, rows) => { resizes.push(cols + 'x' + rows); return resize(cols, rows); };

  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox'] } : {}) });
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  let sockets = 0; page.on('websocket', () => { sockets++; });
  await page.addInitScript(() => { window.previewLoads = 0; window.addEventListener('message', (e) => { if (e.data && e.data.groupsFixture === 'loaded') window.previewLoads++; }); });
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  await settle();

  const tab = (name) => page.locator('.cd-tab', { hasText: name });
  const menu = async (name, row) => { await tab(name).click({ button: 'right' }); await page.getByRole('menuitem', { name: row, exact: true }).click(); };
  const layout = () => page.evaluate(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => [...s.querySelectorAll('.cd-tab')].map((t) => t.textContent.trim()).join(',')).join(' | '));
  const counted = async (label, action, max) => {
    await settle(); const before = resizes.length;
    await action(); await settle(900);
    const made = resizes.slice(before);
    assert.ok(made.length <= max, `${label}: at most ${max} PTY resize(s), got ${made.length} (${made.join(', ')})`);
    return made.length;
  };
  const frame = () => page.frames().find((f) => f !== page.mainFrame());
  const frameState = async () => frame().evaluate(() => ({ id: window.loadId, ticks: window.ticks }));

  // An HTML preview with a live counter: it announces each load and counts while it runs.
  const html = '<!doctype html><html><head><title>Counter</title></head><body><p id="n">0</p><script>window.loadId=Math.random();window.ticks=0;'
    + 'setInterval(function(){window.ticks++;document.getElementById("n").textContent=window.ticks;},40);parent.postMessage({groupsFixture:"loaded"},"*");</script></body></html>';
  await server.openContent({ sessionId: session.id, data: html, kind: 'html', name: 'counter.html' });
  await tab('counter.html').waitFor();
  await page.waitForFunction(() => window.previewLoads === 1);
  await page.waitForFunction(() => document.querySelector('iframe.ct-frame') && document.querySelector('iframe.ct-frame').contentWindow);
  await settle();
  const first = await frameState();
  assert.equal(await page.evaluate(() => document.querySelectorAll('.cd-group-strip').length), 0, 'one group: no group strips');

  // Move the preview into a new group: the terminal comes back beside it at half width — one PTY resize.
  const moveResizes = await counted('move to new group', () => menu('counter.html', 'Move to new group'), 1);
  assert.equal(moveResizes, 1, 'the terminal reappearing at half width resizes its PTY exactly once');
  assert.equal(await layout(), 'Terminal | counter.html');
  assert.equal(await page.locator('#pane-tabs').isHidden(), true);
  const afterMove = await frameState();
  assert.equal(afterMove.id, first.id, 'the preview page was not reloaded by the move');
  assert.ok(afterMove.ticks > first.ticks, 'the preview kept running');
  assert.equal(await page.evaluate(() => window.previewLoads), 1, 'the preview loaded once');
  const geometry = await page.evaluate(() => {
    const term = document.querySelector('#term-panel').getBoundingClientRect(), frame = document.querySelector('iframe.ct-frame').getBoundingClientRect();
    return { termRight: term.right, frameLeft: frame.left, termWidth: term.width, frameWidth: frame.width };
  });
  assert.ok(geometry.termRight <= geometry.frameLeft && geometry.termWidth > 300 && geometry.frameWidth > 300, `side by side: ${JSON.stringify(geometry)}`);

  // Drag the divider: a ghost follows the pointer and the sizes apply once, on release.
  const divider = page.locator('.cd-group-divider');
  const box = await divider.boundingBox();
  const dragResizes = await counted('divider release', async () => {
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 2 + i * 15, box.y + box.height / 2);
    assert.equal(await page.locator('.cd-group-ghost').count(), 1, 'a ghost line shows while dragging');
    await page.mouse.up();
  }, 1);
  assert.equal(dragResizes, 1, 'a divider release resizes the PTY exactly once');
  assert.equal(await page.locator('.cd-group-ghost').count(), 0);
  const widened = await page.evaluate(() => document.querySelector('#term-panel').getBoundingClientRect().width);
  assert.ok(widened > geometry.termWidth + 100, 'the terminal group widened');
  assert.equal((await frameState()).id, first.id, 'the preview survived the resize');

  // A text document arrives beside the terminal; then the terminal moves into the second group.
  await server.openContent({ sessionId: session.id, data: 'plain notes', kind: 'text', name: 'notes.txt' });
  await tab('notes.txt').waitFor();
  assert.equal(await layout(), 'Terminal | counter.html,notes.txt', 'a new document opens beside the terminal');
  await menu('notes.txt', 'Move to group 1');
  assert.equal(await layout(), 'Terminal,notes.txt | counter.html');
  await counted('terminal move', () => menu('Terminal', 'Move to group 2'), 1);
  assert.equal(await layout(), 'notes.txt | Terminal,counter.html');
  assert.equal(await page.locator('#term-panel').isVisible(), true, 'the terminal is visible in group 2');
  assert.equal((await frameState()).id, first.id, 'the preview survived three moves');
  assert.equal(await page.evaluate(() => window.previewLoads), 1);

  if (evidence) await page.screenshot({ path: join(evidence, browserType.name() + '-groups.png') });
  // Typing reaches the terminal sitting in the second group.
  const termBox = await page.locator('#term-panel .xterm-screen').boundingBox();
  await page.mouse.click(termBox.x + 40, termBox.y + 20);
  const before = inputs.length;
  await page.keyboard.type('hello groups');
  const deadline = Date.now() + 3000;
  while (!inputs.slice(before).join('').includes('hello groups') && Date.now() < deadline) await settle(25);
  assert.ok(inputs.slice(before).join('').includes('hello groups'), 'keys typed into the group-2 terminal reach its PTY');
  assert.equal(await page.evaluate(() => document.querySelector('.cd-group-strip.focused .cd-tab.on').textContent.trim()), 'Terminal', 'the terminal group is focused');
  const focusedStrip = () => page.evaluate(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')].findIndex((s) => s.classList.contains('focused')));

  // A file dropped on the second strip opens in that group (the placement rule alone would pick the first).
  await page.evaluate(() => {
    const strip = document.querySelectorAll('#pane-body > .cd-group-strip')[1], r = strip.getBoundingClientRect();
    const dt = new DataTransfer(); dt.items.add(new File(['dropped text'], 'dropped.txt', { type: 'text/plain' }));
    const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 30, clientY: r.top + r.height / 2 };
    const main = document.querySelector('.main');
    for (const type of ['dragenter', 'dragover', 'drop']) main.dispatchEvent(new DragEvent(type, at));
  });
  await tab('dropped.txt').waitFor();
  assert.equal(await layout(), 'notes.txt | Terminal,counter.html,dropped.txt', 'a strip drop opens in that strip\'s group');

  // Clicking from one preview straight into another moves group focus (no top-window focus event in between).
  await tab('counter.html').click();
  await server.openContent({ sessionId: session.id, data: '<!doctype html><html><body><p>second preview</p></body></html>', kind: 'html', name: 'second.html' });
  await tab('second.html').waitFor();
  assert.equal(await layout(), 'notes.txt,second.html | Terminal,counter.html,dropped.txt');
  assert.equal(await focusedStrip(), 1, 'a new preview does not take focus');
  const frames = await page.evaluate(() => [...document.querySelectorAll('iframe.ct-frame')].filter((f) => f.offsetParent).map((f) => { const r = f.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 60 }; }).sort((a, b) => a.x - b.x));
  assert.equal(frames.length, 2, 'two previews side by side');
  await page.mouse.click(frames[0].x, frames[0].y);
  await page.waitForFunction(() => document.querySelector('#pane-body > .cd-group-strip.focused') === document.querySelectorAll('#pane-body > .cd-group-strip')[0], {}, { timeout: 3000 });
  await page.mouse.click(frames[1].x, frames[1].y);
  await page.waitForFunction(() => document.querySelector('#pane-body > .cd-group-strip.focused') === document.querySelectorAll('#pane-body > .cd-group-strip')[1], {}, { timeout: 3000 });

  // A real reconnect (the engine drops the socket; the client reconnects and the engine replays every document):
  // replayed duplicates are ignored, so the layout, focus and the running preview all survive.
  await settle(400);
  const beforeReconnect = await layout(), focusBefore = await focusedStrip(), loadsBefore = await page.evaluate(() => window.previewLoads), socketsBefore = sockets;
  for (const socket of server.clients) socket.close();
  await page.locator('#conn-text').filter({ hasText: 'offline' }).waitFor({ timeout: 5000 }).catch(() => {});
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ timeout: 15000 });
  assert.ok(sockets > socketsBefore, 'the client opened a new socket');
  await settle(800);                               // let the replay land
  await page.waitForFunction((want) => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => [...s.querySelectorAll('.cd-tab')].map((t) => t.textContent.trim()).join(',')).join(' | ') === want, beforeReconnect, { timeout: 10000 });
  assert.equal(await focusedStrip(), focusBefore, 'a reconnect does not move group focus');
  assert.equal(await page.evaluate(() => window.previewLoads), loadsBefore, 'the running preview was not reloaded');

  // Phone width: one strip with every tab; the saved layout returns at desktop width.
  await settle(400);
  const savedKey = 'clideck.groups.v1:' + session.id;
  const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), savedKey);
  assert.equal(saved.groups.length, 2, 'two groups are saved');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.body.classList.contains('mobile-ui'));
  await page.waitForFunction(() => !document.querySelector('.cd-group-strip') && !document.querySelector('#pane-tabs').hidden);
  assert.equal(await page.locator('#pane-tabs .cd-tab').count(), 5, 'phone: every tab in the one strip');
  await settle(400);
  assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).groups.map((g) => g.tabs), savedKey), saved.groups.map((g) => g.tabs), 'phone width does not rewrite the saved layout');
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.equal(await layout(), beforeReconnect, 'desktop width brings the groups back');

  // A reload restores the layout from the replayed tabs.
  await page.reload();
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.equal(await layout(), beforeReconnect, 'a reload restores the groups');

  // Merge all groups returns to the single strip.
  await menu('notes.txt', 'Merge all groups');
  assert.equal(await page.locator('.cd-group-strip').count(), 0);
  assert.equal(await page.locator('#pane-tabs').isVisible(), true);

  // An agent's real `clideck show --split` (CLI → /show → live content.show) opens beside the terminal, and the
  // terminal keeps the keyboard.
  await tab('Terminal').click();
  const termAt = await page.locator('#term-panel .xterm-screen').boundingBox();
  await page.mouse.click(termAt.x + 40, termAt.y + 20);
  await settle(300);
  const cli = await new Promise((done) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/clideck.js'), 'show', '--stdin', '--kind', 'markdown', '--name', 'Split notes', '--split'],
      { env: { ...process.env, CLIDECK_SESSION_ID: session.id, CLIDECK_URL: httpUrl }, cwd: dir });
    let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => done({ code, stderr }));
    child.stdin.end('# Split notes\n\nBeside the terminal.');
  });
  assert.equal(cli.code, 0, cli.stderr);
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.match(await layout(), /^Terminal,.* \| Split notes$/, 'show --split opened a group beside the terminal');
  assert.equal(await focusedStrip(), 0, 'the terminal group keeps focus');
  assert.equal(await page.evaluate(() => document.querySelector('#term-panel').contains(document.activeElement)), true, 'the terminal keeps the keyboard');
  const typedFrom = inputs.length;
  await page.keyboard.type('after split');
  const typedBy = Date.now() + 3000;
  while (!inputs.slice(typedFrom).join('').includes('after split') && Date.now() < typedBy) await settle(25);
  assert.ok(inputs.slice(typedFrom).join('').includes('after split'), 'typing still reaches the PTY after the split');

  // ── Drag tabs between groups with a real mouse ──
  const counterFrame = async () => { for (const f of page.frames()) { try { if (await f.evaluate(() => typeof window.loadId === 'number')) return f; } catch {} } return null; };
  const counterState = async () => (await counterFrame()).evaluate(() => ({ id: window.loadId, ticks: window.ticks }));
  const stripBoxes = () => page.evaluate(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => { const r = s.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }));
  const bodyBox = () => page.evaluate(() => { const r = document.querySelector('#pane-body').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
  const dragTo = async (name, x, y) => {
    const box = await tab(name).first().boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2, { steps: 3 });
    await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2 + 80, { steps: 6 });   // out of the strip
    await page.mouse.move(x, y, { steps: 20 });
    await page.mouse.up();
  };
  const posts = []; page.on('request', (r) => { if (r.method() === 'POST') posts.push(r.url()); });
  await tab('counter.html').first().click();
  await settle(300);
  const counterBefore = await counterState(), loadsBeforeDrag = await page.evaluate(() => window.previewLoads);
  // 1. A document to the other strip, at a position (ahead of "Split notes").
  const splitBox = await tab('Split notes').first().boundingBox();
  const dropAt = await counted('drag to a strip', () => dragTo('counter.html', splitBox.x + 6, splitBox.y + splitBox.height / 2), 1);
  assert.match(await layout(), /\| counter\.html,Split notes$/, 'a dragged tab lands in the other strip, at the position it was dropped');
  // 2. Across the preview, to its group's right edge: a new group.
  const strip2 = (await stripBoxes())[1], body = await bodyBox();
  await counted('drag to an edge', () => dragTo('counter.html', strip2.right - 20, (strip2.bottom + body.bottom) / 2), 1);
  assert.match(await layout(), /\| Split notes \| counter\.html$/, 'dropping on a body\'s right edge makes a new group there');
  const afterDrags = await counterState();
  assert.equal(afterDrags.id, counterBefore.id, 'the dragged preview was never reloaded');
  assert.ok(afterDrags.ticks > counterBefore.ticks, 'and kept running');
  assert.equal(await page.evaluate(() => window.previewLoads), loadsBeforeDrag, 'no load during the drags');
  // 3. The Terminal tab to group 2, and a reorder within a strip.
  const strips3 = await stripBoxes();
  await counted('drag the terminal', () => dragTo('Terminal', (strips3[1].left + strips3[1].right) / 2, (strips3[1].bottom + body.bottom) / 2), 1);
  assert.match((await layout()).split(' | ')[1], /^Terminal,Split notes$/, 'the Terminal tab moves to another group, first in its strip');
  const firstStrip = (await layout()).split(' | ')[0].split(',');
  const lastTab = firstStrip.at(-1), prevTab = firstStrip.at(-2);
  const prevBox = await tab(prevTab).first().boundingBox(), lastBox = await tab(lastTab).first().boundingBox();
  await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2); await page.mouse.down();
  await page.mouse.move(prevBox.x + 2, prevBox.y + prevBox.height / 2, { steps: 15 }); await page.mouse.up();
  await settle(300);
  const reordered = (await layout()).split(' | ')[0].split(',');
  assert.deepEqual(reordered.slice(-2), [lastTab, prevTab], 'a drag inside a strip still reorders it');
  // A render during a drag (a document arrives) ends the drag cleanly, and the next drag works.
  const firstName = (await layout()).split(' | ')[0].split(',')[0];
  const fb = await tab(firstName).first().boundingBox();
  await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 2); await page.mouse.down();
  await page.mouse.move(fb.x + fb.width / 2 + 8, fb.y + fb.height / 2, { steps: 3 });
  await page.mouse.move(fb.x + fb.width / 2 + 8, fb.y + fb.height / 2 + 160, { steps: 8 });
  await page.waitForFunction(() => document.querySelector('#pane-body').classList.contains('cd-tab-dragging'));
  await server.openContent({ sessionId: session.id, data: 'arrived during a drag', kind: 'text', name: 'mid-drag.txt' });
  await tab('mid-drag.txt').waitFor();
  await page.waitForFunction(() => !document.querySelector('#pane-body').classList.contains('cd-tab-dragging') && !document.querySelector('.cd-group-drop'), {}, { timeout: 3000 });
  await page.mouse.move(fb.x + 300, fb.y + 300, { steps: 4 }); await page.mouse.up();
  await settle(200);
  const afterRenderDrag = await layout();
  assert.ok(afterRenderDrag.split(' | ')[0].split(',').includes(firstName), 'the interrupted drag moved nothing');
  const strips4 = await stripBoxes();
  await dragTo('mid-drag.txt', strips4[2].right - 10, (strips4[2].top + strips4[2].bottom) / 2);
  await page.waitForFunction(() => [...document.querySelectorAll('#pane-body > .cd-group-strip')][2]?.textContent.includes('mid-drag.txt'));
  assert.equal(await page.locator('.cd-group-drop').count(), 0, 'a new drag works and ends cleanly');
  assert.deepEqual(posts, [], 'no upload or other request during any tab drag');
  // A file drop on a strip still opens afterwards.
  await page.evaluate(() => {
    const strip = document.querySelectorAll('#pane-body > .cd-group-strip')[2], r = strip.getBoundingClientRect();
    const dt = new DataTransfer(); dt.items.add(new File(['after drags'], 'after-drag.txt', { type: 'text/plain' }));
    const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 30, clientY: r.top + r.height / 2 };
    for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('.main').dispatchEvent(new DragEvent(type, at));
  });
  await tab('after-drag.txt').waitFor();
  const dragged = await layout();
  assert.match(dragged.split(' | ')[2], /after-drag\.txt/, 'a file drop after tab drags still opens in the strip it was dropped on');
  // The dragged layout survives a reload.
  await settle(500);
  await page.reload();
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction((want) => [...document.querySelectorAll('#pane-body > .cd-group-strip')].map((s) => [...s.querySelectorAll('.cd-tab')].map((t) => t.textContent.trim()).join(',')).join(' | ') === want, dragged, { timeout: 10000 });
  // Phone width: dragging a tab does nothing across groups.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.body.classList.contains('mobile-ui') && !document.querySelector('.cd-group-strip'));
  const phoneTab = await page.locator('#pane-tabs .cd-tab').nth(1).boundingBox();
  await page.mouse.move(phoneTab.x + 10, phoneTab.y + 10); await page.mouse.down();
  await page.mouse.move(phoneTab.x + 10, phoneTab.y + 300, { steps: 10 }); await page.mouse.move(380, 500, { steps: 10 }); await page.mouse.up();
  await settle(400);
  assert.equal(await page.locator('.cd-group-drop').count(), 0, 'phone: no drop overlay');
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 3);
  assert.deepEqual((await layout()).split(' | ').map((g) => g.split(',').sort().join()), dragged.split(' | ').map((g) => g.split(',').sort().join()), 'phone: no tab changed group');
  assert.ok(dropAt <= 1);

  // One group: dragging the preview onto the right or left half of its own pane opens a new pane on that side.
  // (Merge from the Terminal tab: a right-click on a tab half under a crowded strip's toolbar scrolls the strip,
  // and a scroll closes menus.)
  await menu('Terminal', 'Merge all groups');
  await page.waitForFunction(() => !document.querySelector('.cd-group-strip'));
  const oneBody = await page.evaluate(() => { const r = document.querySelector('#pane-body').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
  const midY = (oneBody.top + oneBody.bottom) / 2, quarter = (oneBody.right - oneBody.left) / 4;
  const loadsOne = await page.evaluate(() => window.previewLoads), idOne = (await counterState()).id;
  await dragTo('counter.html', oneBody.right - quarter * 1.5, midY);    // middle-right
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.match(await layout(), /^Terminal,.* \| counter\.html$/, 'one group: the right half of its own pane opens a new pane on the right');
  await menu('Terminal', 'Merge all groups');
  await page.waitForFunction(() => !document.querySelector('.cd-group-strip'));
  await dragTo('counter.html', oneBody.left + quarter * 1.5, midY);     // middle-left
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.match(await layout(), /^counter\.html \| Terminal,/, 'one group: the left half opens a new pane on the left');
  // Straight down, with no sideways movement at all: the drag starts and splits on the side it lands.
  await menu('Terminal', 'Merge all groups');
  await page.waitForFunction(() => !document.querySelector('.cd-group-strip'));
  const downBox = await tab('counter.html').first().boundingBox();
  const downX = downBox.x + downBox.width / 2;
  await page.mouse.move(downX, downBox.y + downBox.height / 2); await page.mouse.down();
  await page.mouse.move(downX, midY, { steps: 25 }); await page.mouse.up();
  await page.waitForFunction(() => document.querySelectorAll('#pane-body > .cd-group-strip').length === 2);
  assert.ok((await layout()).split(' | ').some((g) => g === 'counter.html'), 'a tab pulled straight down splits the pane');
  // A sloppy reorder that ends just under the strip does not split.
  await menu('Terminal', 'Merge all groups');
  await page.waitForFunction(() => !document.querySelector('.cd-group-strip'));
  const tabsBefore = await page.evaluate(() => [...document.querySelectorAll('#pane-tabs .cd-tab')].map((t) => t.textContent.trim()).join(','));
  const sloppy = await tab('counter.html').first().boundingBox();
  const resizesBefore = resizes.length;
  await page.mouse.move(sloppy.x + sloppy.width / 2, sloppy.y + sloppy.height / 2); await page.mouse.down();
  await page.mouse.move(sloppy.x + sloppy.width / 2 + 30, sloppy.y + sloppy.height / 2, { steps: 5 });
  await page.mouse.move(sloppy.x + sloppy.width / 2 + 40, oneBody.top + 14, { steps: 5 }); await page.mouse.up();
  await settle(500);
  assert.equal(await page.locator('.cd-group-strip').count(), 0, 'a release just under the strip never splits');
  assert.equal(resizes.length, resizesBefore, 'and resizes nothing');
  assert.equal((await page.evaluate(() => [...document.querySelectorAll('#pane-tabs .cd-tab')].map((t) => t.textContent.trim()))).length, tabsBefore.split(',').length);
  assert.equal((await counterState()).id, idOne, 'the preview was not reloaded by any split');
  assert.equal(await page.evaluate(() => window.previewLoads), loadsOne);
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS ${browserType.name()}: preview survives moves (1 load), PTY resizes per move/release ${moveResizes}/${dragResizes}, typing reaches a group-2 terminal, strip drop, frame-to-frame focus, reconnect keeps layout, phone width merges for display only, reload restores, merge returns to one strip, show --split opens beside the terminal without taking the keyboard, tabs drag between groups (strip, edge, Terminal, reorder, own-pane halves, straight down, no split just under the strip) without reloading the preview`);
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
