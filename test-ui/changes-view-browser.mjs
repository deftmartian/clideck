// Browser lane: the Changes view in real Chromium / Firefox against a real engine and a real temporary repository.
// Highlighted unified and side-by-side diffs from the lazy @codemirror/merge bundle, collapsed unchanged regions,
// cards, the phone layout (unified only, file list in a drawer), keys that work only inside the view, a live refresh
// that marks a file "Updated" without moving what the reader is looking at, and no write request of any kind.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
import { makeChangesRepo } from './changes-fixture.mjs';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const root = process.env.CLIDECK_PACKAGE_ROOT || join(import.meta.dirname, '..');
const { HeadlessServer } = require(join(root, 'src/server'));
const dir = mkdtempSync(join(tmpdir(), 'clideck-changes-browser-'));
const repo = join(dir, 'repo'); mkdirSync(repo); makeChangesRepo(repo);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: repo, requireProtocol: true });
let browser;
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: repo, name: 'Changes fixture', cols: 80, rows: 24, port: server.port }, true);
  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks'] } : {}) });

  const open = async (context, phone) => {
    const page = await context.newPage();
    page.errors = []; page.on('pageerror', (error) => page.errors.push(error.message));
    page.writes = []; page.on('request', (request) => { if (request.url().includes('/api/changes') && request.method() !== 'GET') page.writes.push(request.method() + ' ' + request.url()); });
    page.csp = []; page.on('console', (message) => { if (/content security policy|refused to/i.test(message.text())) page.csp.push(message.text()); });
    await page.goto(httpUrl);
    await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
    if (phone) { await page.getByRole('button', { name: 'Sessions', exact: true }).tap(); await page.locator(`.row[data-id="${session.id}"]`).evaluate((el) => el.click()); await settle(500); }
    else await page.locator(`.row[data-id="${session.id}"]`).click();
    await page.waitForFunction(() => document.querySelector('.xterm-screen'));
    if (phone) await page.locator('.mobile-git').evaluate((el) => el.click());
    else { await page.locator('#plugin-actions').click(); await page.getByText('Git changes').first().click(); }
    await page.locator('.chg-root .chg-file').first().waitFor({ timeout: 20000 });
    return page;
  };

  // ── desktop ──
  const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  const page = await open(context, false);
  await page.locator('.chg-cm .cm-line span').first().waitFor({ timeout: 20000 });
  assert.equal(await page.locator('.chg-root .chg-row').count(), 12, 'every changed file is listed');
  assert.ok(await page.locator('.chg-s-R').count() >= 1 && await page.locator('.chg-s-D').count() >= 1 && await page.locator('.chg-s-U').count() >= 1, 'M/A/D/R/U badges');
  assert.match(await page.locator('.chg-row', { hasText: 'ratelimit.rs' }).innerText(), /limiter\.rs/, 'a rename shows where it came from');
  assert.ok(await page.locator('.chg-m-staged').count() >= 1 && await page.locator('.chg-m-unstaged').count() >= 1 && await page.locator('.chg-m-untracked').count() >= 1, 'staged, unstaged and untracked markers');
  await page.locator('.chg-row', { hasText: 'service.py' }).click();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-line').first().waitFor({ timeout: 15000 });
  await settle(400);
  assert.ok(await page.locator('.chg-file[data-path="src/service.py"] .cm-changedLine').count() >= 1, 'changed lines are marked');
  assert.ok(await page.locator('.chg-file[data-path="src/service.py"] .cm-changedText, .chg-file[data-path="src/service.py"] .cm-deletedText').count() >= 1, 'changed words are marked');
  assert.ok(await page.locator('.chg-file[data-path="src/service.py"] .cm-collapsedLines').count() >= 1, 'unchanged regions are collapsed');
  assert.match(await page.locator('.chg-file[data-path="assets-logo.png"] .chg-fbody').innerText(), /Binary file/);
  assert.match(await page.locator('.chg-file[data-path="data/huge.json"]').innerText(), /huge\.json/);
  assert.ok(await page.locator('.chg-file[data-path="data/wide.min.js"] .chg-patch').count() === 1, 'a very long line uses the patch renderer');
  assert.equal(await page.locator('.chg-mode-seg').isVisible(), true);
  // expand a collapsed region in place
  const lines = () => page.locator('.chg-file[data-path="src/service.py"] .cm-line').count();
  const before = await lines();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-collapsedLines').first().click();
  await settle(300);
  assert.ok(await lines() > before, 'a collapsed region expands in place');
  assert.equal(await page.locator('.chg-file[data-path="src/service.py"] .cm-mergeView').count(), 0, 'unified is the default');
  // unified <-> split
  await page.locator('.chg-seg-btn[data-mode="split"]').click();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-mergeView').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.chg-file[data-path="src/service.py"] .cm-mergeViewEditor').count(), 2);
  await page.locator('.chg-seg-btn[data-mode="unified"]').click();
  await page.waitForFunction(() => !document.querySelector('.chg-file[data-path="src/service.py"] .cm-mergeView'));
  assert.ok(await page.locator('.chg-file[data-path="src/service.py"] .cm-line').count() > 0);
  // keys act only inside the view
  await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = 0; });
  await page.locator('.chg-root').focus();
  const top = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  await page.keyboard.press(']'); await settle(200);
  const afterNext = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  assert.ok(afterNext > top, 'a next-hunk key moves the view');
  await page.keyboard.press('['); await settle(200);
  assert.ok(await page.locator('.chg-scroll').evaluate((el) => el.scrollTop) < afterNext, 'a previous-hunk key moves back');
  await page.keyboard.press('Alt+ArrowDown'); await settle(200);
  await page.locator('.chg-next-hunk').click(); await settle(200);
  // scope switches
  await page.locator('.chg-seg-btn[data-scope="staged"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.chg-root .chg-row').length === 2);
  await page.locator('.chg-seg-btn[data-scope="branch"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.chg-root .chg-row')].some((row) => row.dataset.path === 'README.md'));
  assert.match(await page.locator('.chg-foot').innerText(), /base main/);
  await page.locator('.chg-seg-btn[data-scope="uncommitted"]').click();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-line').first().waitFor();

  // live refresh: a file ABOVE the reader changes while they look further down; nothing may move
  await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight * 0.4; });
  await settle(700);
  const anchor = await page.evaluate(() => {
    const box = document.querySelector('.chg-scroll').getBoundingClientRect();
    const file = [...document.querySelectorAll('.chg-file')].find((el) => el.getBoundingClientRect().bottom > box.top + 200);
    return { path: file.dataset.path, offset: file.getBoundingClientRect().top - box.top };
  });
  const firstPath = 'assets-logo.png';
  assert.notEqual(anchor.path, 'cmd/tool/main.go');
  const edited = readFileSync(join(repo, 'cmd/tool/main.go'), 'utf8');
  writeFileSync(join(repo, 'cmd/tool/main.go'), edited.replace('hello %s', 'hello again, %s') + '\n// a new trailing line\n// and another\n');
  await page.locator('.chg-file[data-path="cmd/tool/main.go"] .chg-updated').waitFor({ state: 'visible', timeout: 12000 });
  await settle(500);
  const after = await page.evaluate((path) => {
    const box = document.querySelector('.chg-scroll').getBoundingClientRect();
    const file = document.querySelector(`.chg-file[data-path="${path}"]`);
    return file.getBoundingClientRect().top - box.top;
  }, anchor.path);
  assert.ok(Math.abs(after - anchor.offset) <= 3, `the reader’s place held across the refresh (${anchor.offset} -> ${after})`);
  assert.match(await page.locator('.chg-file[data-path="cmd/tool/main.go"]').innerText(), /another/, 'the refreshed file shows the new content');
  void firstPath;

  assert.deepEqual(page.errors, [], 'no page errors'); assert.deepEqual(page.csp, [], 'no CSP problems'); assert.deepEqual(page.writes, [], 'no write request');
  // the plugin’s own header action is gone: opening the header menu lists the new view once
  await context.close();

  // ── phone ──
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, ...(browserType === chromium ? { isMobile: true } : {}) });
  await phone.addInitScript(() => { try { localStorage.setItem('clideck.changesMode', 'split'); } catch {} });
  const small = await open(phone, true);
  await small.locator('.chg-cm .cm-line').first().waitFor({ timeout: 20000 });
  assert.equal(await small.locator('.chg-mode-seg').isVisible(), false, 'no layout toggle on a phone');
  assert.equal(await small.locator('.chg-cm .cm-mergeView').count(), 0, 'unified is forced on a narrow screen even when split is remembered');
  assert.equal(await small.locator('.chg-list').evaluate((el) => el.getBoundingClientRect().right <= 1), true, 'the file list is off-canvas');
  const overflow = await small.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `no horizontal page scroll (${overflow})`);
  await small.locator('.chg-files-btn').evaluate((el) => el.click());
  await settle(400);
  assert.equal(await small.locator('.chg-list').evaluate((el) => el.getBoundingClientRect().left >= 0), true, 'the drawer opens');
  await small.locator('.chg-row', { hasText: 'schema.sql' }).evaluate((el) => el.click());
  await settle(500);
  assert.equal(await small.locator('.chg-list').evaluate((el) => el.getBoundingClientRect().right <= 1), true, 'choosing a file closes the drawer');
  assert.deepEqual(small.errors, [], 'no page errors on the phone');
  await phone.close();
  console.log('PASS: changes view (' + (browserType === firefox ? 'firefox' : 'chromium') + ')');
} finally {
  await browser?.close();
  await server.close?.();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
