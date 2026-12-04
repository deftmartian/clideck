// Browser lane — the code view (public/js/fork-code-view.js + the lazy CodeMirror bundle). Real Chromium/Firefox
// against a real engine: highlighted token spans, a light/dark switch that repaints without rebuilding the editor,
// Ctrl+F staying inside the editor, large and long-line files, the offline CSP, and the read-only guarantee.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const root = process.env.CLIDECK_PACKAGE_ROOT || join(import.meta.dirname, '..');
const { HeadlessServer } = require(join(root, 'src/server'));
const { OFFLINE_CSP } = require(join(root, 'src/network-guard'));
const dir = mkdtempSync(join(tmpdir(), 'clideck-code-view-'));
const work = join(dir, 'work');
mkdirSync(work);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Code fixture', cols: 80, rows: 24, port: server.port }, true);

  const source = 'import os\n\n# greet\ndef greet(name):\n    return "hello " + name\n\nprint(greet(os.name), 42)\n';
  writeFileSync(join(work, 'app.py'), source);
  writeFileSync(join(work, 'run.sh'), '#!/bin/sh\necho "hi"\n');
  writeFileSync(join(work, 'mystery.zzz'), 'just words\nin an unknown format\n');
  writeFileSync(join(work, 'big.log'), Array.from({ length: 40000 }, (_, i) => `2026-12-04 12:00:00 INFO request ${i} served in ${i % 97}ms`).join('\n'));
  const bigLines = Array.from({ length: 60000 }, (_, i) => `value_${i} = ${i} + compute(${i % 13}, "item-${i}")`).join('\n');
  writeFileSync(join(work, 'big.py'), bigLines);                                   // ~3 MB
  writeFileSync(join(work, 'huge.py'), bigLines + '\n' + bigLines);                // > 5 MB
  writeFileSync(join(work, 'wide.py'), 'x = "' + 'y'.repeat(20000) + '"\n');
  const show = async (name, kind) => {
    const response = await fetch(`${httpUrl}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, path: join(work, name), ...(kind && { kind }) }) });
    const body = await response.json();
    assert.equal(response.status, 200, `show ${name}: ${JSON.stringify(body)}`);
  };

  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks'] } : {}) });
  const open = async (context) => {
    const page = await context.newPage();
    page.errors = []; page.on('pageerror', (error) => page.errors.push(error.message));
    page.csp = []; page.on('console', (message) => { if (/content security policy|refused to/i.test(message.text())) page.csp.push(message.text()); });
    await page.goto(httpUrl);
    await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
    await page.locator(`.row[data-id="${session.id}"]`).click();
    await page.waitForFunction(() => document.querySelector('.xterm-screen'));
    return page;
  };
  const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  const page = await open(context);
  const tab = (name) => page.locator('.cd-tab', { hasText: name });
  const visibleDoc = () => page.locator('#pane-body > .cd-code:not([hidden]), #pane-body > .cd-render:not([hidden])');

  // 1. Highlighted tokens. The language chunk is fetched on demand: python only, not the whole language set.
  const chunkRequests = [];
  page.on('request', (request) => { if (request.url().includes('/vendor/code/')) chunkRequests.push(request.url().split('/').pop()); });
  await show('app.py');
  await tab('app.py').waitFor();
  const editor = page.locator('.cd-code:not([hidden]) .cm-editor');
  await editor.waitFor({ timeout: 15000 });
  await page.locator('.cd-code:not([hidden]) .cm-line span').first().waitFor();
  const tokens = await page.locator('.cd-code:not([hidden]) .cm-line span').count();
  assert.ok(tokens >= 5, `highlighted token spans present (${tokens})`);
  assert.ok(await page.locator('.cd-code:not([hidden]) .cm-gutters .cm-lineNumbers').count() === 1, 'line numbers');
  assert.match(await page.locator('.cd-code:not([hidden]) .cv-lang').textContent(), /Python · 8 lines/);
  assert.equal(await page.locator('.cd-code:not([hidden]) .cm-content').getAttribute('aria-readonly'), 'true', 'read-only');
  assert.ok(chunkRequests.includes('core.js') && chunkRequests.length >= 2 && chunkRequests.length < 12, `core plus a few chunks, not every language: ${chunkRequests.join(',')}`);
  assert.deepEqual(page.csp, [], 'no CSP or blocked-request console messages');

  // 2. Theme: the token colour comes from a CSS variable, so the switch repaints without rebuilding the editor.
  const keyword = () => page.locator('.cd-code:not([hidden]) .cm-line span', { hasText: /^def$/ }).first();
  const colour = (locator) => locator.evaluate((node) => getComputedStyle(node).color);
  const stamp = await editor.evaluate((node) => (node.__stamp = Math.random()));
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  const dark = await colour(keyword());
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  const light = await colour(keyword());
  assert.notEqual(dark, light, `keyword colour differs between themes (${dark} vs ${light})`);
  assert.equal(dark, 'rgb(232, 148, 111)');
  assert.equal(light, 'rgb(168, 66, 31)');
  assert.equal(await editor.evaluate((node) => node.__stamp), stamp, 'the editor was not rebuilt by the theme switch');
  const bg = (theme) => page.evaluate((value) => { document.documentElement.setAttribute('data-theme', value); return getComputedStyle(document.querySelector('.cd-code:not([hidden]) .cm-editor')).backgroundColor; }, theme);
  assert.notEqual(await bg('dark'), await bg('light'), 'editor surface follows the theme');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  if (process.env.CODE_VIEW_EVIDENCE) {   // optional directory for screenshots
    await page.screenshot({ path: join(process.env.CODE_VIEW_EVIDENCE, 'dark.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({ path: join(process.env.CODE_VIEW_EVIDENCE, 'light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  }

  // 3. Ctrl+F belongs to the editor, not the terminal search or the browser; Escape closes it.
  await page.locator('.cd-code:not([hidden]) .cm-content').click();
  await page.keyboard.press('Control+f');
  await page.locator('.cd-code:not([hidden]) .cm-search').waitFor();
  assert.equal(await page.locator('.terminal-search:not([hidden])').count(), 0, 'the terminal search did not open');
  await page.keyboard.type('greet');
  await page.locator('.cd-code:not([hidden]) .cm-searchMatch').first().waitFor();
  assert.ok(await page.locator('.cd-code:not([hidden]) .cm-searchMatch').count() >= 2, 'search highlights matches');
  await page.keyboard.press('Escape');
  await page.locator('.cd-code:not([hidden]) .cm-search').waitFor({ state: 'detached' });
  // Read-only: typing changes nothing.
  await page.locator('.cd-code:not([hidden]) .cm-content').click();
  await page.keyboard.type('zzz');
  assert.equal(await page.locator('.cd-code:not([hidden]) .cm-content').textContent().then((t) => t.includes('zzz')), false, 'typing is ignored while read-only');

  // 4. Other languages load their own chunk; an unknown extension falls back to the plain view.
  await show('run.sh');
  await tab('run.sh').waitFor();
  await page.locator('.cd-code:not([hidden]) .cv-lang', { hasText: /shell/i }).waitFor();
  await show('mystery.zzz');
  await tab('mystery.zzz').waitFor();
  await page.locator('.cd-render:not([hidden]) .ct-text-body').waitFor();
  assert.equal(await page.locator('.cd-render:not([hidden]) .ct-text-body').textContent(), 'just words\nin an unknown format\n', 'unknown format: the plain text view');

  // 5. Big files. A .log never leaves the plain view; a 3 MB source file is virtualised and stays responsive;
  //    over ~5 MB or with a very long line it falls back to the plain view.
  await show('big.log');
  await tab('big.log').waitFor();
  await page.locator('.cd-render:not([hidden]) .ct-text-body').waitFor();
  assert.equal(await page.locator('.cd-code:not([hidden])').count(), 0, '.log is not in the code view');
  const started = Date.now();
  await show('big.py', 'text');
  await tab('big.py').waitFor();
  await page.locator('.cd-code:not([hidden]) .cm-line').first().waitFor({ timeout: 20000 });
  const opened = Date.now() - started;
  assert.ok(opened < 15000, `3 MB file opens in a reasonable time (${opened} ms)`);
  const rendered = await page.locator('.cd-code:not([hidden]) .cm-line').count();
  assert.ok(rendered < 600, `only visible lines are rendered (${rendered})`);
  const scrolled = Date.now();
  await page.locator('.cd-code:not([hidden]) .cm-scroller').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.locator('.cd-code:not([hidden]) .cm-line', { hasText: 'value_59999' }).waitFor({ timeout: 8000 });
  assert.ok(Date.now() - scrolled < 8000, 'scrolling to the end of a 3 MB file stays responsive');
  const tick = await page.evaluate(() => new Promise((resolve) => { const t = performance.now(); setTimeout(() => resolve(performance.now() - t), 0); }));
  assert.ok(tick < 1500, `the page is still responsive (${Math.round(tick)} ms timer latency)`);
  await show('huge.py', 'text');
  await tab('huge.py').waitFor();
  await page.locator('.cd-render:not([hidden]) .ct-text-body').waitFor({ timeout: 20000 });
  assert.equal(await page.locator('.cd-code:not([hidden])').count(), 0, 'over 5 MB falls back to the plain view');
  await show('wide.py', 'text');
  await tab('wide.py').waitFor();
  await page.locator('.cd-render:not([hidden]) .ct-text-body').waitFor();
  assert.equal(await page.locator('.cd-code:not([hidden])').count(), 0, 'a 20k-character line falls back to the plain view');

  // 6. A missing bundle falls back (the engine without the code-split files).
  const noBundle = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  await noBundle.route('**/vendor/code/**', (route) => route.fulfill({ status: 404, body: '' }));
  const lone = await open(noBundle);
  await lone.locator('.cd-tab', { hasText: 'app.py' }).first().waitFor();
  await lone.locator('.cd-tab', { hasText: 'app.py' }).first().click();
  await lone.locator('.cd-render:not([hidden]) .ct-text-body').waitFor();
  assert.equal(await lone.locator('.cd-render:not([hidden]) .ct-text-body').textContent(), source, 'bundle 404: the plain text view with the same text');
  assert.deepEqual(lone.errors, [], 'bundle 404: no page errors');
  await noBundle.close();

  // 7. Under the offline CSP the bundle and its chunks are same-origin, so nothing is blocked.
  const offline = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  await offline.route('**/*', async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers(), 'content-security-policy': OFFLINE_CSP };
    delete headers['content-encoding']; delete headers['content-length'];   // fetch() hands back the decoded body
    await route.fulfill({ response, headers, body: await response.body() });
  });
  const guarded = await open(offline);
  await guarded.locator('.cd-tab', { hasText: 'app.py' }).first().click();
  await guarded.locator('.cd-code:not([hidden]) .cm-line span').first().waitFor({ timeout: 15000 });
  assert.deepEqual(guarded.csp, [], 'offline CSP: no violations');
  assert.deepEqual(guarded.errors, [], 'offline CSP: no page errors');
  await offline.close();

  assert.deepEqual(page.errors, [], 'no browser runtime errors');
  console.log('PASS: code view highlights, themes via CSS variables, keeps Ctrl+F, copes with large files, and falls back without its bundle');
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
