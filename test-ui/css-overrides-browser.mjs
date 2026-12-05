// Browser lane: the fork stylesheet's overrides, in the real app, in both themes. Menus opened from Settings sit
// above it, dot-folders show in the folder picker, toasts sit above modals, --faint and the white-on-danger fills
// meet 4.5:1 on every surface, and reduced motion stops decorative animation but not spinners.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const { HeadlessServer } = require(process.env.CLIDECK_PACKAGE_ROOT ? join(process.env.CLIDECK_PACKAGE_ROOT, 'src/server') : '../src/server');
const dir = mkdtempSync(join(tmpdir(), 'clideck-css-overrides-'));
mkdirSync(join(dir, '.dotdir')); mkdirSync(join(dir, 'plain'));
const server = new HeadlessServer({ port: 0, dataDir: dir, cwd: dir, requireProtocol: true });
let browser;
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox'] } : {}) });
  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: theme });
    const page = await context.newPage();
    const errors = []; page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript((t) => localStorage.setItem('clideck.theme', t), theme);
    await page.goto(httpUrl);
    await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
    // Topmost element at the centre of a selector's box, as 'self' when it is the element or inside it.
    const topmost = (selector) => page.evaluate((s) => {
      const el = document.querySelector(s); if (!el) return 'missing';
      const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return el.contains(hit) ? 'self' : (hit && String(hit.className));
    }, selector);

    // Menu opened from Settings.
    await page.locator('#settings-btn').click();
    await page.locator('.set-cat', { hasText: 'CLI Agents' }).click();
    await page.locator('.set-add').first().click({ force: true });
    assert.equal(await topmost('.set-add-menu'), 'self', `${theme}: "+ Add agent" menu is behind Settings`);

    // Folder picker from Settings > General, with hidden folders on.
    await page.locator('.set-cat', { hasText: 'General' }).click({ force: true });
    await page.locator('.set-browse').first().click();
    await page.locator('.fp-overlay.show').waitFor();
    await page.locator('.fp-hidden').click();
    await page.locator('.fp-row.is-dot').first().waitFor();
    const dots = await page.evaluate(() => [...document.querySelectorAll('.fp-row.is-dot')].map((r) => getComputedStyle(r).display));
    assert.ok(dots.length > 0 && dots.every((d) => d === 'flex'), `${theme}: dot-folders hidden (${dots})`);

    // Toast over the picker.
    await page.evaluate(async () => { const { toast } = await import('/js/ui/toast.js'); toast({ type: 'error', title: 'Over a modal', duration: 0 }); });
    await page.locator('.toaster .toast, .toaster > *').first().waitFor();
    await page.waitForTimeout(500);
    assert.equal(await topmost('.toaster > *'), 'self', `${theme}: toast is behind the folder picker`);

    // Contrast: --faint on every surface, white on the solid danger fill.
    const ratios = await page.evaluate(() => {
      const probe = document.createElement('span'); document.body.append(probe);
      const rgb = (v) => { probe.style.color = v; const m = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number); return m.slice(0, 3); };
      const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const cr = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
      const faint = rgb('var(--faint)'); const out = {};
      for (const s of ['--bg-side', '--bg', '--term-bg', '--surface-1', '--surface-2', '--surface-3']) out[s] = cr(faint, rgb(`var(${s})`));
      out['white/danger-solid'] = cr([255, 255, 255], rgb('var(--danger-solid)'));
      probe.remove(); return out;
    });
    for (const [name, ratio] of Object.entries(ratios)) assert.ok(ratio >= 4.5, `${theme}: ${name} is ${ratio.toFixed(2)}:1`);

    // Reduced motion.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const motion = await page.evaluate(() => {
      const make = (cls) => { const e = document.createElement('div'); e.className = cls; document.body.append(e); const c = getComputedStyle(e); const r = [c.animationName, c.animationIterationCount, parseFloat(c.animationDuration)]; e.remove(); return r; };
      return { pulse: make('presence attention'), drop: make('pcard-glow'), spinner: make('fp-spin') };
    });
    assert.equal(motion.pulse[1], '1', `${theme}: pulse still loops`);
    assert.equal(motion.drop[1], '1', `${theme}: glow still loops`);
    assert.equal(motion.spinner[1], 'infinite', `${theme}: spinner stopped`);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(`css-overrides browser lane passed (${browserType.name()})`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}
