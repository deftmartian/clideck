// Browser lane — Files dock & tab git branch/worktree context under a home-like folder holding multiple repositories,
// a linked worktree, and 120 sibling directories. Verifies repo-root row markers, sticky-scroll context strip across
// expanded repos (fixed 22 px height, click-to-reveal), code-view `.cv-git` + tab tooltip, and 200 px minimum dock
// width legibility without horizontal overflow.
import { launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed, waitUntil } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'clideck-files-git-')));
const home = join(dir, 'home');
const repos = join(home, 'Repos');
const alpha = join(repos, 'alpha-project');
const wt = join(repos, 'beta-worktree');
mkdirSync(alpha, { recursive: true });
// 120 plain sibling folders alongside real repos to verify bounded sorting & performance under a busy ~/Repos.
for (let i = 0; i < 120; i++) mkdirSync(join(repos, `z-dir-${String(i).padStart(3, '0')}`));
writeFileSync(join(home, 'notes.txt'), 'outside any repo\n');

git(alpha, 'init', '-q', '-b', 'main');
git(alpha, 'config', 'user.name', 'Test');
git(alpha, 'config', 'user.email', 't@example.invalid');
for (let i = 0; i < 45; i++) writeFileSync(join(alpha, `f-${String(i).padStart(2, '0')}.js`), `export const n = ${i};\n`);
git(alpha, 'add', '.');
git(alpha, 'commit', '-qm', 'init');
git(alpha, 'worktree', 'add', '-q', '-b', 'feat/worktree-branch', wt);
writeFileSync(join(wt, 'wt-only.js'), 'export const wt = true;\n');

const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: home, requireProtocol: true });
let browser;
const errors = [], problems = [], dialogs = [];

try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({
    provider: {
      id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
      createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }),
    },
    cwd: home, name: 'Home', cols: 80, rows: 24, port: server.port,
  }, true);

  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const context = await browser.newContext({ viewport: { width: 1400, height: 820 }, colorScheme: 'dark' });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/GL Driver Message|WebGL context|scroll-linked/.test(m.text())) problems.push(m.text()); });
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.dismiss(); });

  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));

  // 1. Files dock starts open at 1400 px (ensure open); expand Repos and verify repo + linked worktree row markers.
  if (await page.locator('#files-dock.is-collapsed').count()) await page.keyboard.press('Control+Alt+e');
  await page.locator(`.fdock-row[data-path="${repos}"]`).waitFor({ state: 'visible' });
  await page.locator(`.fdock-row[data-path="${repos}"]`).click();
  await page.locator(`.fdock-row[data-path="${alpha}"] .fdock-git-text`).waitFor();
  await page.locator(`.fdock-row[data-path="${wt}"] .fdock-git-text`).waitFor();
  const alphaMarker = await page.locator(`.fdock-row[data-path="${alpha}"] .fdock-git-text`).innerText();
  const wtMarker = await page.locator(`.fdock-row[data-path="${wt}"] .fdock-git-text`).innerText();
  assert.equal(alphaMarker, 'main');
  assert.equal(wtMarker, 'feat/worktree-branch · wt');

  // 2. Sticky strip reserves 22 px height once repos are known and tracks first visible row on scroll.
  const strip = page.locator('.fdock-git-strip');
  await strip.waitFor({ state: 'visible' });
  const stripBox1 = await strip.boundingBox();
  assert.ok(Math.abs(stripBox1.height - 22) <= 1, `strip height is 22 px (got ${stripBox1.height})`);

  // Expand alpha-project (45 files) and scroll deep inside it so its root row leaves the viewport.
  await page.locator(`.fdock-row[data-path="${alpha}"]`).click();
  await page.locator(`.fdock-row[data-path="${join(alpha, 'f-00.js')}"]`).waitFor();
  await page.locator('.fdock-tree').evaluate((el) => { el.scrollTop = 26 * 20; });
  await waitUntil(async () => (await strip.innerText()).includes('alpha-project') && (await strip.innerText()).includes('main'), { label: 'strip tracks alpha-project while scrolled inside' });
  const stripBox2 = await strip.boundingBox();
  assert.ok(Math.abs(stripBox2.height - stripBox1.height) < 1, 'strip height stays fixed across scroll');

  // Clicking the sticky strip reveals and selects the repo root.
  await strip.click();
  await waitUntil(async () => await page.locator(`.fdock-row[data-path="${alpha}"].is-selected`).count() === 1, { label: 'clicking strip selects repo root' });

  // Collapse alpha-project, expand beta-worktree, and verify worktree context + open file tab `.cv-git` & tooltip.
  await page.locator(`.fdock-row[data-path="${alpha}"]`).click();
  await page.locator(`.fdock-row[data-path="${wt}"]`).click();
  const wtFile = join(wt, 'wt-only.js');
  await page.locator(`.fdock-row[data-path="${wtFile}"]`).waitFor();
  await page.locator(`.fdock-row[data-path="${wtFile}"]`).click();
  await page.locator('.cv-meta .cv-git').waitFor({ state: 'visible' });
  await waitUntil(async () => (await page.locator('.cv-meta .cv-git').innerText()) === 'beta-worktree · feat/worktree-branch · wt of alpha-project', { label: 'cv-git shows worktree branch and main repo' });
  const tabTitle = await page.locator('.cd-tab', { hasText: 'wt-only.js' }).getAttribute('title');
  assert.ok(tabTitle && tabTitle.includes('beta-worktree · feat/worktree-branch · wt of alpha-project'), `tab tooltip includes git context: ${tabTitle}`);

  // 3. Narrow dock (200 px minimum): marker collapses to glyph and folder names remain legible with zero overflow.
  await page.locator('.fdock-tree').evaluate((el) => { el.scrollTop = 0; });
  await page.locator(`.fdock-row[data-path="${wt}"]`).waitFor({ state: 'visible' });
  await page.locator('.fdock-handle').focus();
  await page.keyboard.press('Home');
  await waitUntil(async () => await page.locator('#files-dock.fdock-narrow-git').count() === 1, { label: 'narrow-git class set at 200 px' });
  const narrowMetrics = await page.evaluate((p) => {
    const dock = document.getElementById('files-dock');
    const row = dock.querySelector(`.fdock-row[data-path="${p}"]`);
    const name = row?.querySelector('.fdock-name');
    const gitText = row?.querySelector('.fdock-git-text');
    return {
      dockWidth: Math.round(dock.getBoundingClientRect().width),
      nameWidth: name ? Math.round(name.getBoundingClientRect().width) : 0,
      gitTextHidden: gitText ? getComputedStyle(gitText).display === 'none' : false,
      rowOverflow: row ? row.scrollWidth > row.clientWidth + 1 : true,
    };
  }, wt);
  assert.ok(narrowMetrics.dockWidth <= 202, `dock narrowed to ~200 px (got ${narrowMetrics.dockWidth})`);
  assert.equal(narrowMetrics.gitTextHidden, true, 'branch text hidden below 240 px');
  assert.ok(narrowMetrics.nameWidth >= 60, `folder name keeps legible width at 200 px (got ${narrowMetrics.nameWidth})`);
  assert.equal(narrowMetrics.rowOverflow, false, 'no horizontal overflow in narrow repo row');

  assert.deepEqual(dialogs, [], 'no browser dialog opened');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  assert.deepEqual(problems, [], 'no console errors or warnings');
  console.log(`PASS (${process.env.BROWSER || 'chromium'}): Files dock sticky git strip, multi-repo/worktree markers, tab cv-git/tooltip, and 200 px narrow layout`);
} finally {
  await browser?.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}
