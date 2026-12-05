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

    // Everything below builds elements with the app's real classes inside the live page, so the served stylesheets
    // (app.css, then fork.css) decide the result. Each assertion fails if its fork.css rule is deleted.
    const probe = (html, fn, arg) => page.evaluate(({ html, fn, arg }) => {
      const host = document.createElement('div'); host.id = 'css-probe'; host.innerHTML = html; document.body.append(host);
      const rgb = (v) => v.match(/[\d.]+/g).map(Number);
      const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const cr = (a, b) => { const [hi, lo] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
      try { return new Function('host', 'cr', 'arg', `return (${fn})(host, cr, arg)`)(host, cr, arg); } finally { host.remove(); }
    }, { html, fn: fn.toString(), arg });

    // --faint on every surface; dim keeps a visible step above faint.
    const tokens = await probe('', (host, cr) => {
      const p = document.createElement('span'); host.append(p);
      const col = (v) => { p.style.color = v; return getComputedStyle(p).color; };
      const out = {};
      for (const s of ['--bg-side', '--bg', '--term-bg', '--surface-1', '--surface-2', '--surface-3']) out[s] = cr(col('var(--faint)'), col(`var(${s})`));
      return out;
    });
    for (const [name, ratio] of Object.entries(tokens)) assert.ok(ratio >= 4.5, `${theme}: --faint on ${name} is ${ratio.toFixed(2)}:1`);

    // The global [hidden] rule beats an author display (.fp-row is display:flex).
    assert.equal(await probe('<button class="fp-row" hidden>x</button>', (h) => getComputedStyle(h.firstChild).display), 'none', `${theme}: [hidden] does not hide`);

    // A folder picker opened from a menu sits above that menu.
    const above = await probe('<div class="menu" style="left:100px;top:100px;width:200px;height:200px"></div><div class="fp-overlay show" style="inset:0"><div class="fp-modal" style="width:100%;height:100%"></div></div>',
      () => document.elementFromPoint(200, 200)?.className);
    assert.equal(above, 'fp-modal', `${theme}: the picker is under a menu (${above})`);

    // Solid danger fills carry white text at 4.5:1 or better.
    for (const cls of ['set-del-yes', 'tasks-stop-confirm', 'engine-banner']) {
      const ratio = await probe(`<button class="${cls}">x</button>`, (h, cr) => { const c = getComputedStyle(h.firstChild); return cr(c.color, c.backgroundColor); });
      assert.ok(ratio >= 4.5, `${theme}: .${cls} text is ${ratio.toFixed(2)}:1 on its fill`);
    }

    // The completed task tick is readable against its box.
    const tick = await probe('<ul><li class="md-task done"><span class="md-check"></span></li></ul>', (h, cr) => {
      const box = h.querySelector('.md-check'); return cr(getComputedStyle(box, '::after').borderRightColor, getComputedStyle(box).backgroundColor);
    });
    assert.ok(tick >= 4.5, `${theme}: task tick is ${tick.toFixed(2)}:1`);

    // The audio player keeps its border (the upstream rule used an undefined token and lost it).
    const border = await probe('<aside class="plugin-audio"></aside>', (h) => { const c = getComputedStyle(h.firstChild); return [c.borderTopStyle, c.borderTopWidth]; });
    assert.deepEqual(border, ['solid', '1px'], `${theme}: the audio player has no border`);

    // Keyboard reveals: the rename pencil (but not while editing) and a non-active row's menu button.
    const rename = await probe('<header class="term-head"><button class="th-rename" id="a" style="transition:none">x</button><button class="th-rename editing" id="b" style="transition:none">x</button></header>', (h) => {
      const o = {}; h.querySelector('#a').focus(); o.idle = getComputedStyle(h.querySelector('#a')).opacity; o.editing = getComputedStyle(h.querySelector('#b')).opacity; return o;
    });
    assert.equal(rename.idle, '0.6', `${theme}: the rename pencil stays hidden for keyboard focus`);
    assert.equal(rename.editing, '1', `${theme}: the editing pencil is dimmed`);
    const row = await probe('<div class="row"><button id="focus">x</button><span class="r-time">1m</span><button class="r-menu-btn">m</button></div>', (h) => {
      const before = getComputedStyle(h.querySelector('.r-menu-btn')).display; h.querySelector('#focus').focus();
      return [before, getComputedStyle(h.querySelector('.r-menu-btn')).display, getComputedStyle(h.querySelector('.r-time')).display];
    });
    assert.deepEqual(row, ['none', 'grid', 'none'], `${theme}: a focused row does not reveal its menu button (${row})`);

    // Reduced motion: the animations exist first, then stop, except spinners.
    const animated = () => probe('<div class="presence attention"></div><div class="pcard-glow"></div><div class="fp-spin"></div>', (h) =>
      [...h.children].map((e) => { const c = getComputedStyle(e); return [c.animationName, c.animationIterationCount]; }));
    const normal = await animated();
    assert.ok(normal.every(([name]) => name !== 'none'), `${theme}: probe elements have no animation (${normal})`);
    assert.ok(normal[0][1] === 'infinite' && normal[1][1] === 'infinite', `${theme}: probe animations do not loop`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await animated();
    assert.equal(reduced[0][1], '1', `${theme}: pulse still loops`);
    assert.equal(reduced[1][1], '1', `${theme}: glow still loops`);
    assert.equal(reduced[2][1], 'infinite', `${theme}: spinner stopped`);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // The three top banners never overlap, on a desktop and on a phone-width window.
    for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      const boxes = await page.evaluate(async () => {
        document.getElementById('engine-banner-text').textContent = 'This engine is outdated: restart CliDeck to load the new version';
        document.getElementById('pwa-update-message').textContent = 'A new version is ready.';
        document.getElementById('engine-banner').hidden = false; document.getElementById('pwa-update-banner').hidden = false;
        const cs = document.createElement('aside'); cs.className = 'connection-status'; cs.textContent = 'Connecting'; cs.id = 'cs-probe'; document.body.append(cs);
        await new Promise((resolve) => setTimeout(resolve, 400));   // the engine banner drops in with an animation
        const r = (e) => { const b = e.getBoundingClientRect(); return [b.top, b.bottom]; };
        const out = [document.getElementById('engine-banner'), document.getElementById('pwa-update-banner'), cs].map(r);
        document.getElementById('engine-banner').hidden = true; document.getElementById('pwa-update-banner').hidden = true; cs.remove();
        return out;
      });
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++)
        assert.ok(boxes[i][1] <= boxes[j][0] + 0.5 || boxes[j][1] <= boxes[i][0] + 0.5, `${theme} ${size.width}px: banners ${i} and ${j} overlap (${JSON.stringify(boxes)})`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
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
