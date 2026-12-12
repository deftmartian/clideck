// Browser lane — the code view (public/js/fork-code-view.js + the lazy CodeMirror bundle). Real Chromium/Firefox
// against a real engine: highlighted token spans, a light/dark switch that repaints without rebuilding the editor,
// Ctrl+F staying inside the editor, large and long-line files, the offline CSP, and the read-only guarantee.
import { launchBrowser, root, HeadlessServer, ONBOARDED, assertBundleServed } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { OFFLINE_CSP } = require(join(root, 'src/network-guard'));
const dir = mkdtempSync(join(tmpdir(), 'clideck-code-view-'));
const work = join(dir, 'work');
mkdirSync(work);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Code fixture', cols: 80, rows: 24, port: server.port }, true);

  const source = 'import os\n\n# greet\ndef greet(name):\n    return "hello " + name\n\nprint(greet(os.name), 42)\n';
  writeFileSync(join(work, 'app.py'), source);
  writeFileSync(join(work, 'run.sh'), '#!/bin/sh\necho "hi"\n');
  writeFileSync(join(work, 'main.tf'), '# web\nresource "aws_instance" "web" {\n  ami = var.ami\n}\n');
  writeFileSync(join(work, 'site.yml'), '---\n- hosts: all\n  tasks: []\n');
  writeFileSync(join(work, 'unit.service.j2'), '[Service]\nExecStart={{ bin }}\n{% if x %}\nRestart=always\n{% endif %}\n');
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

  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const open = async (context) => {
    const page = await context.newPage();
    page.errors = []; page.on('pageerror', (error) => page.errors.push(error.message));
    page.consoleProblems = []; page.on('console', (message) => { if (['error', 'warning'].includes(message.type()) && !/GL Driver Message|WebGL context|scroll-linked/.test(message.text())) page.consoleProblems.push(message.text()); });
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
  // Round 1: Title-case labels, a match counter, and a styled check box.
  const panel = '.cd-code:not([hidden]) .cm-search';
  assert.equal(await page.locator(`${panel} button[name=next]`).textContent(), 'Next');
  assert.equal(await page.locator(`${panel} button[name=select]`).textContent(), 'All');
  assert.match(await page.locator(`${panel} label`).first().textContent(), /^Match case$/);
  await page.waitForFunction(() => /^1 of \d+\+?$/.test(document.querySelector('.cd-code:not([hidden]) .cm-searchCount')?.textContent || ''));   // the first match is selected
  await page.locator(`${panel} input[name=case]`).check();
  await page.locator(`${panel} input[name=case]`).uncheck();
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
  // Terraform has its own tokenizer; Ansible YAML and Jinja unit templates are labelled by their real language.
  await show('main.tf');
  await tab('main.tf').waitFor();
  await page.locator('.cd-code:not([hidden]) .cv-lang', { hasText: /^Terraform · 5 lines/ }).waitFor();
  const keyColour = await page.locator('.cd-code:not([hidden]) .cm-line span', { hasText: /^resource$/ }).first().evaluate((node) => getComputedStyle(node).color);
  const plainColour = await page.locator('.cd-code:not([hidden]) .cm-content').evaluate((node) => getComputedStyle(node).color);
  assert.notEqual(keyColour, plainColour, `the resource keyword is coloured (${keyColour} vs ${plainColour})`);
  await show('site.yml');
  await tab('site.yml').waitFor();
  await page.locator('.cd-code:not([hidden]) .cv-lang', { hasText: /^YAML ·/ }).waitFor();
  await show('unit.service.j2');
  await tab('unit.service.j2').waitFor();
  await page.locator('.cd-code:not([hidden]) .cv-lang', { hasText: /^Jinja \(Properties files\) ·/ }).waitFor();
  assert.ok(await page.locator('.cd-code:not([hidden]) .cm-line span', { hasText: /^if$/ }).count() >= 1, 'the Jinja tag word is highlighted');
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

  // 8. Editing: read-only until Edit is turned on; Ctrl+S persists to disk (mode kept, CRLF kept); undo and replace
  //    work; an outside change reloads a clean buffer silently and offers Reload / Keep mine to a dirty one; a
  //    dirty tab asks before it closes; inline previews cannot be edited.
  const editPath = join(work, 'editme.py');
  writeFileSync(editPath, 'a = 1\nb = 2\n');
  chmodSync(editPath, 0o640);
  await show('editme.py');
  await tab('editme.py').waitFor();
  const doc = '.cd-code:not([hidden])';
  await page.locator(`${doc} .cm-line`).first().waitFor();
  const edit = page.locator('.cv-edit');
  const note = () => page.locator(`${doc} .cv-note`).textContent();
  assert.equal(await edit.getAttribute('aria-pressed'), 'false', 'read-only by default');
  await edit.click();
  await page.locator(`${doc} .cv-note`, { hasText: /^Editing/ }).waitFor();
  assert.equal(await page.locator(`${doc} .cm-content`).getAttribute('aria-readonly'), null, 'editable now');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('c = 3');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  assert.match(await note(), /Unsaved changes/, 'dirty note');
  assert.equal(readFileSync(editPath, 'utf8'), 'a = 1\nb = 2\n', 'nothing is written before Save');
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => !document.querySelector('.cd-code:not([hidden]) .cm-content').textContent.includes('c = 3'), null, { timeout: 3000 }).catch(async () => { throw new Error('undo removes the typing; saw ' + JSON.stringify(await page.locator('.cd-code:not([hidden]) .cm-content').textContent())); });
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Control+s');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.equal(readFileSync(editPath, 'utf8'), 'a = 1\nb = 2\nc = 3', 'Ctrl+S writes the file');
  assert.equal(statSync(editPath).mode & 0o7777, 0o640, 'mode kept');
  assert.equal(await note(), 'Saved');
  // Ctrl+H opens find and replace.
  await page.keyboard.press('Control+h');
  await page.locator(`${doc} .cm-search input[name=replace]`).waitFor();
  const rowTops = await page.evaluate(() => { const p = document.querySelector(".cd-code:not([hidden]) .cm-search"); const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; }; return [mid(p.querySelector("input[name=replace]")), mid(p.querySelector("button[name=replace]")), mid(p.querySelector("button[name=replaceAll]"))]; });
  assert.ok(Math.max(...rowTops) - Math.min(...rowTops) <= 1.5, "Replace and Replace all stay on the replace row: " + rowTops.join(","));
  await page.keyboard.press('Escape');
  // An outside change with a clean buffer reloads silently.
  writeFileSync(editPath, 'a = 1\nb = 2\nc = 3\nd = 4 # outside\n');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator(`${doc} .cm-line`, { hasText: 'd = 4 # outside' }).waitFor();
  assert.equal(await tab('editme.py').locator('.cd-tab-dirty').count(), 0, 'silent reload leaves the tab clean');
  // ... and with a dirty buffer it asks.
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('e = 5\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  writeFileSync(editPath, 'rewritten outside\n');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator(`${doc} .cv-banner:not([hidden])`).waitFor();
  assert.ok(await page.locator(`${doc} .cm-content`).textContent().then((t) => t.includes('e = 5')), 'the dirty buffer is kept');
  await page.locator(`${doc} .cv-banner button`, { hasText: 'Keep mine' }).click();
  await page.keyboard.press('Control+s');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.equal(readFileSync(editPath, 'utf8'), 'a = 1\nb = 2\nc = 3\nd = 4 # outside\ne = 5\n', 'Keep mine then Save overwrites');
  // Toolbar clicks return focus to the editor, so Ctrl+S saves instead of reaching the browser's Save Page.
  await page.evaluate(() => { window.__saveKeys = []; window.addEventListener('keydown', (e) => { if (e.key === 's' && e.ctrlKey) window.__saveKeys.push(e.defaultPrevented); }); });
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('g = 7\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  await page.locator('.cv-wrap').click();
  await page.keyboard.press('Control+s');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.ok(readFileSync(editPath, 'utf8').includes('g = 7'), 'Ctrl+S after clicking Wrap saved');
  await page.locator('.cv-wrap').click();   // wrap back to its stored default
  // Status notes: a conflict found by Save replaces "Saving…" with the banner, and typing during a save is not "Saved".
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('h = 8\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  const onDisk = readFileSync(editPath, 'utf8');
  writeFileSync(editPath, onDisk + '# outside again\n');
  await page.keyboard.press('Control+s');
  await page.locator(`${doc} .cv-banner:not([hidden])`).waitFor();
  assert.doesNotMatch(await note(), /Saving/, 'the conflict banner replaces the Saving note');
  await page.locator(`${doc} .cv-banner button`, { hasText: 'Reload' }).click();
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('i = 9\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  await page.route('**/save', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  const saveSent = page.waitForRequest((request) => request.url().includes('/save'));
  const saveAnswered = page.waitForResponse((response) => response.url().includes('/save'));
  await page.keyboard.press('Control+s');
  await saveSent;   // the request carries the text to save, so the typing below lands after it was captured
  await page.locator(`${doc} .cv-note`, { hasText: /^Saving/ }).waitFor();
  await page.keyboard.type('j = 10\n');
  await saveAnswered;
  // The answer may flash "Saved" before the editor notices the text typed during the save; what matters is where it ends.
  await page.locator(`${doc} .cv-note`, { hasText: /Unsaved changes/ }).waitFor({ timeout: 3000 });
  assert.match(await note(), /Unsaved changes/, 'typing during a save leaves the unsaved note, not "Saved"');
  await page.unroute('**/save');
  await page.keyboard.press('Control+s');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  // ... and with focus left on a toolbar button, the viewer-level handler still saves.
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.type('h = 8\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  await page.evaluate(() => document.querySelector('.cv-wrap').focus());
  await page.keyboard.press('Control+s');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.ok(readFileSync(editPath, 'utf8').includes('h = 8'), 'Ctrl+S with a toolbar button focused saved');
  const saveKeys = await page.evaluate(() => window.__saveKeys);
  assert.ok(saveKeys.length > 0 && saveKeys.every(Boolean), 'the browser Save Page default was always prevented');
  // Dirty again, then try to close: Cancel keeps the tab, OK closes it.
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.type('f = 6\n');
  await tab('editme.py').locator('.cd-tab-dirty').waitFor();
  page.once('dialog', (dialog) => dialog.dismiss());
  await tab('editme.py').locator('.cd-tab-x').click();
  await settle(200);
  assert.equal(await tab('editme.py').count(), 1, 'Cancel keeps a dirty tab');
  page.once('dialog', (dialog) => dialog.accept());
  await tab('editme.py').locator('.cd-tab-x').click();
  await tab('editme.py').waitFor({ state: 'detached' });
  assert.equal(readFileSync(editPath, 'utf8').includes('f = 6'), false, 'discarded edits were never written');
  // CRLF survives a save.
  const crlfPath = join(work, 'win.py');
  writeFileSync(crlfPath, 'x = 1\r\ny = 2\r\n');
  await show('win.py');
  await tab('win.py').waitFor();
  await page.locator(`${doc} .cm-line`).first().waitFor();
  await page.locator('.cv-edit').click();
  await page.locator(`${doc} .cv-note`, { hasText: /^Editing/ }).waitFor();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('z = 3\n');
  await page.keyboard.press('Control+s');
  await tab('win.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.equal(readFileSync(crlfPath, 'utf8'), 'x = 1\r\ny = 2\r\nz = 3\r\n', 'CRLF line endings kept');
  // A piped preview (no file) cannot be edited.
  const piped = await fetch(`${httpUrl}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, payload: 'print(1)\n', kind: 'text', name: 'piped.py' }) });
  assert.equal(piped.status, 200);
  await tab('piped.py').waitFor();
  await page.locator(`${doc} .cm-line`).first().waitFor();
  assert.equal(await page.locator('.cv-edit').isDisabled(), true, 'piped preview: Edit disabled');
  assert.match(await note(), /Read-only/);

  // 9. Find and replace. Find works read-only; Replace and Replace All only while editing; Ctrl+F / Ctrl+H /
  //    Enter / Shift+Enter / Escape belong to the editor.
  const findPath = join(work, 'find.py');
  writeFileSync(findPath, 'foo = 1\nbar = foo + foo\nbaz = Foo\n');
  await show('find.py');
  await tab('find.py').waitFor();
  await page.locator(`${doc} .cm-line`).first().waitFor();
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+f');
  await page.locator(`${doc} .cm-search`).waitFor();
  assert.equal(await page.locator(`${doc} .cm-search input[name=replace]`).count(), 0, 'no replace field while read-only');
  await page.keyboard.type('foo');
  await page.waitForFunction(() => document.querySelectorAll('.cd-code:not([hidden]) .cm-searchMatch').length >= 4);   // foo x3 + Foo (case-insensitive)
  assert.equal(await page.locator(`${doc} .cm-search input[name=case]`).count(), 1, 'match-case option present');
  assert.equal(await page.locator(`${doc} .cm-search input[name=re]`).count(), 1, 'regex option present');
  assert.equal(await page.locator(`${doc} .cm-search input[name=word]`).count(), 1, 'whole-word option present');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Enter');
  assert.equal(await page.locator(`${doc} .cm-search input[main-field], ${doc} .cm-search input[name=search]`).first().evaluate((n) => n === document.activeElement), true, 'Enter / Shift+Enter keep focus in the search field');
  await page.keyboard.press('Escape');
  await page.locator(`${doc} .cm-search`).waitFor({ state: 'detached' });
  await page.locator('.cv-edit').click();
  await page.locator(`${doc} .cv-note`, { hasText: /^Editing/ }).waitFor();
  await page.keyboard.press('Control+h');
  const replaceField = page.locator(`${doc} .cm-search input[name=replace]`);
  await replaceField.waitFor();
  assert.equal(await page.locator(`${doc} .cm-search button[name=replaceAll]`).count(), 1, 'Replace All button present');
  await page.locator(`${doc} .cm-search input[name=search]`).fill('foo');
  await page.locator(`${doc} .cm-search input[name=case]`).check();
  await replaceField.fill('qux');
  await page.locator(`${doc} .cm-search button[name=replaceAll]`).click();
  await tab('find.py').locator('.cd-tab-dirty').waitFor();
  assert.equal(readFileSync(findPath, 'utf8'), 'foo = 1\nbar = foo + foo\nbaz = Foo\n', 'not written until saved');
  await page.keyboard.press('Escape');
  await page.locator(`${doc} .cm-content`).click();
  await page.keyboard.press('Control+s');
  await tab('find.py').locator('.cd-tab-dirty').waitFor({ state: 'detached' });
  assert.equal(readFileSync(findPath, 'utf8'), 'qux = 1\nbar = qux + qux\nbaz = Foo\n', 'Replace All (match case) replaced every occurrence; Ctrl+S persisted it');

  // 10. Line wrapping: off by default (a long line scrolls sideways), on = no horizontal scroll; remembered.
  const longPath = join(work, 'long.py');
  writeFileSync(longPath, 'x = "' + 'word '.repeat(80) + '"\ny = 1\n');
  await show('long.py');
  await tab('long.py').waitFor();
  await page.locator(`${doc} .cm-line`).first().waitFor();
  const scroller = page.locator(`${doc} .cm-scroller`);
  const overflows = () => scroller.evaluate((n) => n.scrollWidth > n.clientWidth + 1);
  assert.equal(await overflows(), true, 'wrap off: the long line scrolls horizontally');
  await page.locator('.cv-wrap').click();
  assert.equal(await page.locator('.cv-wrap').getAttribute('aria-pressed'), 'true');
  assert.equal(await overflows(), false, 'wrap on: no horizontal scroll');
  assert.equal(await page.evaluate(() => localStorage.getItem('clideck.codeWrap')), '1', 'remembered');
  await page.locator('.cv-wrap').click();
  assert.equal(await overflows(), true, 'wrap off again');

  // 10b. A clean buffer reloaded because the file changed keeps its scroll position and cursor.
  const scrollPath = join(work, 'scroll.py');
  const scrollBody = Array.from({ length: 600 }, (_, i) => `v${i} = ${i}`).join('\n') + '\n';
  writeFileSync(scrollPath, scrollBody);
  await show('scroll.py');
  await tab('scroll.py').waitFor();
  await page.locator(`${doc} .cm-line`).first().waitFor();
  await page.locator('.cv-edit').click();
  await page.locator(`${doc} .cv-note`, { hasText: /^Editing/ }).waitFor();
  await page.locator(`${doc} .cm-scroller`).evaluate((n) => { n.scrollTop = 3000; });
  await settle(300);
  await page.locator(`${doc} .cm-line`).nth(4).click();
  const place = () => page.evaluate(() => ({ top: document.querySelector('.cd-code:not([hidden]) .cm-scroller').scrollTop, line: (getSelection().anchorNode?.parentElement?.closest('.cm-line') || getSelection().anchorNode?.closest?.('.cm-line'))?.textContent || '' }));
  const placed = await place();
  assert.ok(placed.top > 2000 && /^v\d+ = \d+$/.test(placed.line), 'scrolled and placed the cursor: ' + JSON.stringify(placed));
  writeFileSync(scrollPath, scrollBody + 'tail = 1\n');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator(`${doc} .cv-note`, { hasText: /^Reloaded/ }).waitFor();
  await settle(300);
  const kept = await place();
  assert.ok(Math.abs(kept.top - placed.top) <= 2, `a clean reload keeps the scroll position (${placed.top} -> ${kept.top})`);
  assert.equal(kept.line, placed.line, 'a clean reload keeps the cursor on its line');
  await page.locator('.cv-edit').click();   // back to read-only

  // 11. Languages with grammar quirks: markdown (GFM, fenced code) and diff shown as text, a Go file. No console noise.
  writeFileSync(join(work, 'notes.md'), '# Title\n\n~~gone~~ and `code`\n\n```js\nconst a = "x";\n```\n');
  writeFileSync(join(work, 'change.diff'), '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old  \n+new\n');
  writeFileSync(join(work, 'main.go'), 'package main\n\nfunc (s *S) Close() error { return fmt.Errorf("x") }\n');
  for (const [name, kind, lang] of [['notes.md', 'text', /Markdown/], ['change.diff', 'text', /diff/i], ['main.go', undefined, /Go/]]) {
    await show(name, kind);
    await tab(name).waitFor();
    await page.locator(`${doc} .cv-lang`, { hasText: lang }).waitFor();
  }
  await page.locator(`${doc} .cm-line span`).first().waitFor();
  assert.deepEqual(page.consoleProblems, [], 'no console errors or warnings across the languages shown');

  assert.deepEqual(page.errors, [], 'no browser runtime errors');
  console.log('PASS: code view highlights, themes via CSS variables, keeps Ctrl+F, copes with large files, and falls back without its bundle');
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
