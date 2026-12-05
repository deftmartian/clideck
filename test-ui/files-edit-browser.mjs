// Browser lane — click to edit from Files, against a real engine in Chromium (or Firefox with BROWSER=firefox).
// A single click on a .md file in Files opens it in the preview tab; Edit switches that tab to the code view; typing
// and Ctrl+S write the file on disk; Preview shows the new text. A second single click replaces a preview tab, an
// edited one stays. FILES_EDIT_EVIDENCE=<dir> also writes dark and light screenshots of Preview and Edit.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
const browserType = process.env.BROWSER === 'firefox' ? firefox : chromium;
const require = createRequire(import.meta.url);
const root = process.env.CLIDECK_PACKAGE_ROOT || join(import.meta.dirname, '..');
const { HeadlessServer } = require(join(root, 'src/server'));
const dir = mkdtempSync(join(tmpdir(), 'clideck-files-edit-'));
const work = join(dir, 'work');
mkdirSync(work);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
try {
  server.configStore.update({ onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } });
  const { httpUrl } = await server.listen();
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Files fixture', cols: 80, rows: 24, port: server.port }, true);

  const notes = join(work, 'notes.md');
  writeFileSync(notes, '# Field notes\n\nThe **first** paragraph.\n\n- one\n- two\n\n```js\nconst answer = 42;\n```\n');
  writeFileSync(join(work, 'app.py'), 'import os\n\ndef greet(name):\n    return "hello " + name\n');
  writeFileSync(join(work, 'run.sh'), '#!/bin/sh\necho "hi"\n');
  writeFileSync(join(work, 'todo.txt'), 'plain words\n');

  browser = await browserType.launch({ headless: true, ...(browserType === chromium ? { args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks'] } : {}) });
  const context = await browser.newContext({ viewport: { width: 1400, height: 880 } });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const problems = []; page.on('console', (message) => { if (['error', 'warning'].includes(message.type()) && !/GL Driver Message|WebGL context|scroll-linked/.test(message.text())) problems.push(message.text()); });
  const dialogs = []; page.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  const theme = (value) => page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), value);
  const shoot = async (name) => {
    if (!process.env.FILES_EDIT_EVIDENCE) return;
    for (const mode of ['dark', 'light']) { await theme(mode); await page.waitForTimeout(250); await page.screenshot({ path: join(process.env.FILES_EDIT_EVIDENCE, `${name}-${mode}.png`) }); }
    await theme('dark');
  };
  const tab = (name) => page.locator('.cd-tab', { hasText: name });

  // 1. A single click on a .md file in Files opens it, rendered, in a preview tab, with Files still on screen.
  await page.locator('#th-files').click();
  const file = (name) => page.locator('.files-row', { has: page.locator('.files-name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
  await file('notes.md').waitFor();
  await file('notes.md').click();
  await tab('notes.md').waitFor();
  const view = page.locator('.md-view');
  await view.getByText('Field notes').waitFor();
  assert.ok(/preview/.test(await tab('notes.md').getAttribute('class')), 'the tab is a preview tab');
  assert.ok(await page.locator('.files-workspace').isVisible(), 'Files stays visible beside the document');
  assert.equal(await page.locator('.cd-code').count(), 0, 'Markdown opens rendered, without the editor');
  await shoot('files-markdown-preview');

  // 2. Edit turns the same tab into the editor; typing and Ctrl+S write the file.
  const mode = page.locator('.cd-viewer-actions .cv-mode');
  assert.equal(await mode.getAttribute('aria-label'), 'Edit');
  await mode.click();
  const content = page.locator('.cd-code:not([hidden]) .cm-content');
  await content.waitFor();
  await page.waitForFunction(() => document.querySelector('.cd-code:not([hidden]) .cv-note')?.textContent.startsWith('Editing'));
  assert.equal(await tab('notes.md').count(), 1, 'still one notes.md tab');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nADDED IN THE BROWSER\n');
  await page.locator('.cd-tab.dirty', { hasText: 'notes.md' }).waitFor();
  assert.ok(!/preview/.test(await tab('notes.md').getAttribute('class')), 'an edit pins the tab');
  assert.ok(!readFileSync(notes, 'utf8').includes('ADDED IN THE BROWSER'), 'nothing written before saving');
  await shoot('files-markdown-edit');
  // Unsaved text survives a round trip through Preview.
  await mode.click();
  await view.getByText('ADDED IN THE BROWSER').waitFor();
  assert.ok(await page.locator('.cd-tab.dirty', { hasText: 'notes.md' }).count() === 1, 'still marked unsaved while previewing');
  await mode.click();
  await content.waitFor();
  await content.click();
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('.cd-code:not([hidden]) .cv-note')?.textContent === 'Saved');
  assert.equal(readFileSync(notes, 'utf8'), '# Field notes\n\nThe **first** paragraph.\n\n- one\n- two\n\n```js\nconst answer = 42;\n```\n\nADDED IN THE BROWSER\n', 'the file on disk changed');
  await page.locator('.cd-tab.dirty').waitFor({ state: 'detached' });

  // 3. Preview re-renders from the saved text.
  await mode.click();
  await view.getByText('ADDED IN THE BROWSER').waitFor();
  assert.equal(await page.locator('.cd-code:not([hidden])').count(), 0, 'the editor is hidden in Preview');

  // 4. Preview tabs: the next single click replaces one; a pinned tab stays.
  await file('app.py').click();
  await tab('app.py').waitFor();
  await page.locator('.cd-code:not([hidden]) .cm-content').waitFor();
  await page.waitForFunction(() => document.querySelector('.cd-code:not([hidden]) .cv-note')?.textContent.startsWith('Editing'));
  assert.ok(/preview/.test(await tab('app.py').getAttribute('class')), 'code opens in a preview tab, already editable');
  await file('run.sh').click();
  await tab('run.sh').waitFor();
  await tab('app.py').waitFor({ state: 'detached' });
  assert.equal(await tab('notes.md').count(), 1, 'the edited Markdown tab stayed');
  await file('todo.txt').dblclick();
  await tab('todo.txt').waitFor();
  await tab('run.sh').waitFor({ state: 'detached' });
  assert.ok(!/preview/.test(await tab('todo.txt').getAttribute('class')), 'a double-click pins');
  await page.waitForFunction(() => [...document.querySelectorAll('.cd-code:not([hidden]) .cv-note')].some((n) => n.textContent.startsWith('Editing')));

  assert.deepEqual(dialogs, [], 'no browser dialog opened');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  assert.deepEqual(problems, [], 'no console errors or warnings');
  console.log('PASS: a click in Files opens a Markdown file in a preview tab; Edit, type, Ctrl+S write it; Preview shows the new text');
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
