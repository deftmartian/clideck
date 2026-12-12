// Browser lane — the Files dock at scale and under hostile input: a 4,000-entry folder renders windowed and a
// changed listing patches quickly (Chromium asserted; Firefox reported), hostile names stay inert, a symlink
// loop stays finite, the Layout select clears the dock (open and collapsed), and the phone drawer traps focus.
import { chromium, isFirefox, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const firefoxRun = isFirefox;
const dir = mkdtempSync(join(tmpdir(), 'clideck-files-scale-'));
const work = join(dir, 'work');
mkdirSync(work);
for (let i = 0; i < 4000; i++) writeFileSync(join(work, `f${String(i).padStart(4, '0')}.txt`), '');
writeFileSync(join(work, 'zz<img src=x onerror=window.__pwned=1>.txt'), 'x');
symlinkSync('.', join(work, 'loop'));
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
const errors = [];
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const a = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Big', cols: 80, rows: 24, port: server.port }, true);
  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const context = await browser.newContext({ viewport: { width: 1400, height: 880 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('clideck.filesDock.open', '1'));
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${a.id}"]`).click();
  await page.locator('.fdock-row').first().waitFor();

  const count = () => page.locator('.fdock-row').count();
  assert.ok(await count() < 120, `only the visible rows exist (${await count()})`);
  await page.locator('.fdock-tree').evaluate((tree) => { tree.scrollTop = tree.scrollHeight; });
  await page.locator('.fdock-name', { hasText: 'onerror' }).waitFor();
  assert.equal(await page.locator('.fdock-tree img').count(), 0, 'a hostile name made no element');
  assert.equal(await page.evaluate(() => window.__pwned), undefined, 'a hostile name did not run');

  // A symlink loop opens to a note, not a tower of folders.
  await page.locator('.fdock-tree').evaluate((tree) => { tree.scrollTop = 0; });
  await page.locator('.fdock-name', { hasText: /^loop$/ }).click();
  await page.locator('.fdock-note', { hasText: 'leads back' }).waitFor();
  assert.ok(await count() < 120);

  // A taller window draws the rows it can now show, without any scrolling.
  await page.locator('.fdock-tree').evaluate((tree) => { tree.scrollTop = 0; });
  await page.setViewportSize({ width: 1400, height: 600 });
  await page.waitForTimeout(300);
  await page.setViewportSize({ width: 1400, height: 1900 });
  await page.waitForFunction(() => {
    const tree = document.querySelector('.fdock-tree'), rows = [...tree.querySelectorAll('.fdock-row')];
    const bottom = Math.max(...rows.map((row) => row.offsetTop + row.offsetHeight));
    return bottom >= tree.clientHeight - 2;
  }, null, { timeout: 5000 });
  assert.equal(await page.locator('.fdock-tree').evaluate((tree) => tree.scrollTop), 0, 'no scrolling was needed');
  await page.setViewportSize({ width: 1400, height: 880 });

  // Re-render time for a changed listing: rename 40 files, press Refresh, and watch the page. "Latency" runs from
  // the click to the new name on screen (it includes the engine's listing of 4,000 entries); "worst frame gap" is
  // how long the page was frozen at any point (the figure the 100 ms budget is about).
  await page.locator('.fdock-tree').evaluate((tree) => { tree.scrollTop = 0; });
  await page.locator('.fdock-name', { hasText: /^f0000\.txt$/ }).waitFor();
  for (let i = 0; i < 40; i++) renameSync(join(work, `f${String(i).padStart(4, '0')}.txt`), join(work, `a${String(i).padStart(4, '0')}.txt`));
  await page.evaluate(() => {
    window.__gap = 0; let last = performance.now();
    const frame = (now) => { window.__gap = Math.max(window.__gap, now - last); last = now; requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    window.__t0 = performance.now();
  });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.fdock-name')].some((n) => n.textContent === 'a0000.txt'));
  const timing = await page.evaluate(() => new Promise((resolve) => setTimeout(() => resolve({ latency: performance.now() - window.__t0, gap: window.__gap }), 300)));
  const label = process.env.BROWSER || 'chromium';
  console.log(`  perf (${label}): 4,000 entries, 40 renamed to sort first: new name on screen after the Refresh click in ${timing.latency.toFixed(0)} ms (includes the listing); worst frame gap ${timing.gap.toFixed(0)} ms`);
  if (!firefoxRun) assert.ok(timing.gap < 100, `a changed listing re-renders in under 100 ms (worst frame gap ${timing.gap} ms)`);

  // Search over the same 4,000 entries: typing draws at most 100 results, and the page is never frozen while it does.
  await page.evaluate(() => { window.__gap = 0; });
  const searchField = page.locator('.fdock-search-input');
  await searchField.click();
  await searchField.pressSequentially('f00', { delay: 40 });
  await page.waitForFunction(() => /Showing 100 of/.test(document.querySelector('.fdock-search-status')?.textContent || ''), null, { timeout: 8000 });
  assert.equal(await page.locator('.fdock-res').count(), 100, 'the results page is capped at 100 rows');
  await searchField.fill('a0039');
  await page.waitForFunction(() => document.querySelectorAll('.fdock-res').length === 1 && document.querySelector('.fdock-res').getAttribute('aria-label') === 'a0039.txt', null, { timeout: 8000 });
  const searchGap = await page.evaluate(() => window.__gap);
  console.log(`  perf (${label}): searching 4,000 entries while typing: worst frame gap ${searchGap.toFixed(0)} ms`);
  if (!firefoxRun) assert.ok(searchGap < 100, `typing a search stays under 100 ms per frame (worst frame gap ${searchGap} ms)`);
  await searchField.press('Escape');
  await page.locator('.fdock-tree').waitFor({ state: 'visible' });

  // The Layout select no longer floats over the window on desktop (it lives in Settings > Appearance).
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('interface-mode')).display), 'none', 'no floating Layout select on desktop');
  // At a narrow width with the desktop layout forced, the select appears in the corner and stays clear of the dock.
  await page.evaluate(() => localStorage.setItem('clideck.touchUiMode', 'desktop'));
  await page.setViewportSize({ width: 650, height: 880 });
  await page.reload();
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.getElementById('files-dock') && !document.body.classList.contains('mobile-ui'));
  const overlap = () => page.evaluate(() => {
    const s = document.getElementById('interface-mode').getBoundingClientRect(), d = document.getElementById('files-dock').getBoundingClientRect();
    return { shown: getComputedStyle(document.getElementById('interface-mode')).display !== 'none', hit: !(s.right <= d.left || s.left >= d.right || s.bottom <= d.top || s.top >= d.bottom) };
  });
  const collapsedNow = () => page.evaluate(() => document.getElementById('files-dock').classList.contains('is-collapsed'));
  const setCollapsed = async (want) => { if ((await collapsedNow()) !== want) await page.keyboard.press('Control+Alt+e'); await page.waitForFunction((w) => document.getElementById('files-dock').classList.contains('is-collapsed') === w, want); };
  await setCollapsed(false);
  assert.equal((await overlap()).hit, false, 'narrow: the Layout select is clear of the open dock (or steps aside)');
  await setCollapsed(true);
  assert.deepEqual(await overlap(), { shown: true, hit: false }, 'narrow: and of the collapsed strip');
  await page.evaluate(() => localStorage.removeItem('clideck.touchUiMode'));
  await page.setViewportSize({ width: 1400, height: 880 });

  // Narrow windows with the dock saved open: the terminal keeps its room, and the corner select covers nothing.
  for (const width of [650, 800, 980]) {
    const narrow = await browser.newContext({ viewport: { width, height: 880 } });
    await narrow.addInitScript(() => { try { localStorage.setItem('clideck.filesDock.open', '1'); localStorage.setItem('clideck.touchUiMode', 'desktop'); } catch {} });
    const np = await narrow.newPage();
    np.on('pageerror', (error) => errors.push(error.message));
    await np.goto(httpUrl);
    await np.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
    await np.waitForFunction(() => document.getElementById('files-dock') && !document.body.classList.contains('mobile-ui'));
    const measure = () => np.evaluate(() => {
      const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 ? r : null; };
      const hit = (a, b) => !!a && !!b && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
      const sel = box(document.getElementById('interface-mode'));
      const dockBox = box(document.getElementById('files-dock'));
      const pane = box(document.getElementById('term-panel')) || box(document.getElementById('pane-body'));
      return { dockShown: !document.getElementById('files-dock').classList.contains('is-collapsed'), pane: pane ? pane.width : 0,
        select: !!sel, overBell: hit(sel, box(document.getElementById('notify-btn'))), overGear: hit(sel, box(document.getElementById('settings-btn'))),
        overDock: hit(sel, dockBox), overSidebar: hit(sel, box(document.querySelector('.sidebar'))) };
    });
    const closed = await measure();
    assert.equal(closed.dockShown, false, `${width} px: a saved-open dock starts as the strip`);
    console.log(`  narrow ${width}: terminal pane ${Math.round(closed.pane)} px with the saved-open dock collapsed by the window`);
    if (width >= 800) assert.ok(closed.pane >= 400, `${width} px: the terminal pane keeps its room (${closed.pane} px)`);
    assert.deepEqual([closed.overBell, closed.overGear, closed.overDock, closed.overSidebar], [false, false, false, false], `${width} px: the Layout select covers nothing with the dock collapsed`);
    await np.keyboard.press('Control+Alt+e');
    await np.waitForFunction(() => !document.getElementById('files-dock').classList.contains('is-collapsed'));
    const opened = await measure();
    assert.deepEqual([opened.overBell, opened.overGear, opened.overDock, opened.overSidebar], [false, false, false, false], `${width} px: the Layout select covers nothing with the dock opened by the reader`);
    await narrow.close();
  }

  // Phone drawer: the page behind is inert, Escape returns focus.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, ...(!firefoxRun ? { isMobile: true } : {}) });
  const m = await phone.newPage();
  m.on('pageerror', (error) => errors.push(error.message));
  await m.goto(httpUrl);
  await m.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
  await m.getByRole('button', { name: 'Sessions', exact: true }).tap();   // the phone keeps the session list in a drawer
  await m.locator(`.row[data-id="${a.id}"]`).tap();
  await m.getByRole('button', { name: 'Session actions', exact: true }).tap();
  await m.getByRole('button', { name: 'Files', exact: true }).tap();
  await m.locator('#files-dock.is-drawer-open').waitFor();
  assert.equal(await m.evaluate(() => document.getElementById('files-dock').getAttribute('aria-modal')), 'true');
  assert.equal(await m.evaluate(() => !!document.getElementById('rp').inert), true, 'the page behind is inert');
  await m.keyboard.press('Escape');
  await m.waitForFunction(() => !document.getElementById('files-dock').classList.contains('is-drawer-open'));
  assert.equal(await m.evaluate(() => !!document.getElementById('rp').inert), false);
  assert.ok(await m.evaluate(() => document.activeElement && document.activeElement !== document.body), 'focus went back to a control');
  await phone.close();
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS (${label}): windowed 4,000 rows, inert names, loop-safe, Layout select clear, drawer focus`);
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
