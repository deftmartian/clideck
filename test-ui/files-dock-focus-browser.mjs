// Browser lane: the Files dock keeps the keyboard while document tabs are open. A tab-strip redraw (opening a
// preview, an agent showing a document) used to refocus xterm whenever the terminal's group counted as focused,
// so arrow, Delete and Enter keys went to the agent's PTY, a rename lost its input, and Ctrl+Alt+E ended in the
// terminal. The PTY here is a process that logs every byte it receives.
import { chromium, isFirefox, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed, waitUntil } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const firefoxRun = isFirefox;
const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'clideck-dock-focus-'));
const work = join(dir, 'work'); mkdirSync(work);
for (const n of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) writeFileSync(join(work, n), n + '\n');
const log = join(dir, 'pty-input.log');
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = `const fs=require('fs');process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',(d)=>{fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(d.toString())+'\\n')});process.stdout.write('READY\\r\\n')`;
  const a = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Alpha', cols: 80, rows: 24, port: server.port }, true);
  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(httpUrl); await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${a.id}"]`).click(); await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  const row = (name) => page.locator(`.fdock-row[aria-label=${JSON.stringify(name)}]`);
  const where = () => page.evaluate(() => { const e = document.activeElement; return e && e.closest ? (e.closest('.fdock-tree') ? 'tree' : e.closest('.fdock-form') ? 'form' : e.closest('#files-dock') ? 'dock' : e.closest('.xterm') ? 'terminal' : e.tagName) : ''; });
  const input = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));   // two frames: whatever a render queued has run
  await row('b.txt').waitFor(); await frames();
  const base = input().length;

  // 1. A single click on a file opens a preview tab; the keyboard stays in the tree.
  await row('b.txt').click(); await page.locator('.cd-tab').nth(1).waitFor(); await frames();
  assert.ok(await page.locator('.cd-tab').count() >= 2, 'a preview tab is open');
  assert.equal(await where(), 'tree', 'after a file click, focus is still in the tree');
  await page.keyboard.press('ArrowDown'); await page.locator('.fdock-row[aria-selected="true"][aria-label="c.txt"]').waitFor();
  assert.equal(await page.locator('.fdock-row[aria-selected="true"]').getAttribute('aria-label'), 'c.txt', 'ArrowDown moves the tree selection');
  await page.keyboard.press('Delete'); await page.locator('.fdock-form').waitFor(); await frames();
  assert.equal(await page.locator('.fdock-form').count(), 1, 'Delete opens the delete form');
  assert.equal(await where(), 'form', 'and focus is in the form, not the terminal');
  await page.keyboard.press('Escape'); await page.locator('.fdock-form').waitFor({ state: 'detached' });
  assert.deepEqual(input().slice(base), [], 'nothing reached the agent');

  // 2. A half-typed rename keeps its input when the agent shows a document.
  await row('b.txt').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.locator('.fdock-form input').fill('half-typed');
  await server.openContent({ sessionId: a.id, path: join(work, 'd.txt') });
  await page.locator('.cd-tab', { hasText: 'd.txt' }).waitFor(); await frames();   // the document tab is in, and the render it caused has run
  assert.equal(await where(), 'form', 'a rename form keeps focus when the agent shows a document');
  assert.equal(await page.locator('.fdock-form input').inputValue(), 'half-typed', 'and its text');
  await page.keyboard.press('Escape'); await page.locator('.fdock-form').waitFor({ state: 'detached' });

  // 3. Ctrl+Alt+E from the terminal, with document tabs open, ends in the tree.
  await page.locator('.cd-tab-term').click(); await frames(); await page.locator('.xterm-screen').first().click();
  await waitUntil(async () => (await where()) === 'terminal', { label: 'the terminal to take the keyboard' });
  assert.equal(await where(), 'terminal', 'the terminal has the keyboard');
  await page.keyboard.press('Control+Alt+e'); await page.locator('#files-dock.is-collapsed').waitFor({ state: 'attached' });   // collapse
  await page.keyboard.press('Control+Alt+e'); await page.waitForFunction(() => !document.getElementById('files-dock').classList.contains('is-collapsed')); await frames();   // open again
  assert.equal(await where(), 'tree', 'Ctrl+Alt+E with tabs open lands in the tree');
  assert.deepEqual(input().slice(base), [], 'the agent still received nothing');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS (${process.env.BROWSER || 'chromium'}): the Files dock keeps the keyboard with document tabs open`);
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
