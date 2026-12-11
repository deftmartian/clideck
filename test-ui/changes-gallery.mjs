// Review-only gallery: screenshots the Changes view for a realistic repository, dark and light, unified and split,
// desktop and phone. Usage: GALLERY_OUT=<dir> node test-ui/changes-gallery.mjs
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { makeChangesRepo } from './changes-fixture.mjs';
const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, '..');
const { HeadlessServer } = require(join(root, 'src/server'));
const out = process.env.GALLERY_OUT; mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'clideck-changes-gallery-'));
const repo = join(dir, 'repo'); mkdirSync(repo); makeChangesRepo(repo);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: repo, requireProtocol: true });
const settle = (ms = 500) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: repo, name: 'Limiter work', cols: 80, rows: 24, port: server.port }, true);
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks'] });
  const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
  for (const [device, viewport] of Object.entries(sizes)) {
    for (const theme of ['dark', 'light']) {
      for (const mode of ['unified', 'split']) {
        if (device === 'phone' && mode === 'split') continue;
        const context = await browser.newContext({ viewport, deviceScaleFactor: 1, ...(device === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
        await context.addInitScript(([t, m]) => { try { localStorage.setItem('clideck.changesMode', m); localStorage.setItem('clideck.theme', t); } catch {} }, [theme, mode]);
        const page = await context.newPage();
        page.on('pageerror', (e) => console.log('pageerror', e.message));
        await page.goto(httpUrl);
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
        if (device === 'phone') { await page.getByRole('button', { name: 'Sessions', exact: true }).tap(); await page.locator(`.row[data-id="${session.id}"]`).evaluate((el) => el.click()); await settle(600); }
        else await page.locator(`.row[data-id="${session.id}"]`).click();
        await page.waitForFunction(() => document.querySelector('.xterm-screen'));
        if (device === 'phone') await page.locator('.mobile-git').evaluate((el) => el.click()); else { await page.locator('#plugin-actions').click(); await page.getByText('Git changes').first().click(); }
        await page.locator('.chg-file').first().waitFor({ timeout: 15000 });
        await page.locator('.chg-cm .cm-line').first().waitFor({ timeout: 15000 });
        await settle(900);
        const name = `${device}-${theme}-${mode}`;
        await page.screenshot({ path: join(out, name + '.png') });
        // scrolled to the middle and to the cards at the end
        await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight * 0.45; });
        await settle(700); await page.screenshot({ path: join(out, name + '-mid.png') });
        await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await settle(900); await page.screenshot({ path: join(out, name + '-end.png') });
        if (device === 'phone' && theme === 'dark') {
          await page.locator('.chg-files-btn').evaluate((el) => el.click()); await settle(400); await page.screenshot({ path: join(out, name + '-drawer.png') });
          await page.locator('.chg-view-seg [data-view="tree"]').evaluate((el) => el.click()); await settle(400); await page.screenshot({ path: join(out, name + '-drawer-tree.png') });
        }
        if (device === 'desktop' && mode === 'unified') {
          await page.locator('.chg-seg-btn[data-scope="branch"]').click(); await settle(1500);
          await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = 0; }); await settle(500);
          await page.screenshot({ path: join(out, name + '-branch.png') });
          // the folder tree, with one folder closed
          await page.locator('.chg-view-seg [data-view="tree"]').click(); await settle(500);
          await page.locator('.chg-dir-row .chg-dir-btn').last().click(); await settle(300);
          await page.screenshot({ path: join(out, name + '-tree.png') });
          // the pinned tab, opened the way an agent opens it
          await new Promise((resolve) => execFile(process.execPath, [join(root, 'bin/clideck.js'), 'changes', '--range', 'main...HEAD', '--split'],
            { cwd: repo, env: { PATH: process.env.PATH, HOME: dir, CLIDECK_URL: httpUrl, CLIDECK_SESSION_ID: session.id } }, resolve));
          await page.locator('.chg-root.pinned .chg-cm .cm-line').first().waitFor({ timeout: 15000 }); await settle(900);
          await page.screenshot({ path: join(out, name + '-pinned.png') });
        }
        await context.close();
      }
    }
  }
  console.log('gallery written to', out);
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close?.();
  rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}
