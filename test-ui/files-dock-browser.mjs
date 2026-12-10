// Browser lane — the Files dock against a real engine in Chromium (or Firefox with BROWSER=firefox).
// Ctrl+Alt+E toggles the dock and focuses its tree; a folder expands in place; a click on a .md opens it, Edit,
// typing and Ctrl+S change the file on disk; collapsing gives the terminal its width back and the PTY gains
// columns (expanding takes them away again); switching session changes the tree and back restores it; the width
// is dragged and, with the open state, survives a reload; a context-menu rename runs through the inline form.
// FILES_DOCK_EVIDENCE=<dir> also writes screenshots (open and collapsed, dark and light).
import { chromium, firefox, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed, waitUntil } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'clideck-files-dock-'));
const work = join(dir, 'work'), other = join(dir, 'other');
mkdirSync(join(work, 'docs'), { recursive: true }); mkdirSync(other);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true });
let browser;
const errors = [], problems = [], dialogs = [];
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const start = (name, cwd) => server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd, name, cols: 80, rows: 24, port: server.port }, true);
  const a = start('Alpha', work), b = start('Beta', other);

  const notes = join(work, 'docs', 'notes.md');
  writeFileSync(notes, '# Notes\n\nfirst paragraph\n');
  writeFileSync(join(work, 'readme.txt'), 'hello\n');
  writeFileSync(join(other, 'beta-only.txt'), 'b\n');

  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const context = await browser.newContext({ viewport: { width: 1400, height: 880 }, colorScheme: 'dark' });
  let page = await context.newPage();
  const watch = (target) => {
  target.on('pageerror', (error) => errors.push(error.message));
  target.on('console', (message) => { if (['error', 'warning'].includes(message.type()) && !/GL Driver Message|WebGL context|scroll-linked/.test(message.text())) problems.push(message.text()); });
  target.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  };
  watch(page);
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${a.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  const evidence = process.env.FILES_DOCK_EVIDENCE;
  if (evidence) mkdirSync(evidence, { recursive: true });
  const shoot = async (name) => {
    if (!evidence) return;
    for (const mode of ['dark', 'light']) {   // the theme follows the system preference, so the terminal re-themes too
      await page.emulateMedia({ colorScheme: mode });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(evidence, `${name}-${mode}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'dark' });
  };
  let dock = page.locator('#files-dock');
  const treeRow = (name) => page.locator('.fdock-row', { has: page.locator('.fdock-name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
  const tab = (name) => page.locator('.cd-tab', { hasText: name });
  const termWidth = () => page.locator('#term').evaluate((node) => node.getBoundingClientRect().width);
  const dockWidth = () => dock.evaluate((node) => node.getBoundingClientRect().width);
  // The dock and terminal animate to their new widths; settled means neither has moved for five samples in a row.
  const settle = async () => {
    let last = '', still = 0;
    await waitUntil(async () => { const now = `${await termWidth()}/${await dockWidth()}`; still = now === last ? still + 1 : 0; last = now; return still >= 5; }, { interval: 50, label: 'the dock layout to stop moving' });
  };
  const collapsed = () => dock.evaluate((node) => node.classList.contains('is-collapsed'));

  // 1. The dock is on the right, open by default, showing the focused session's working folder.
  await treeRow('readme.txt').waitFor();
  assert.ok(await dock.isVisible(), 'the dock is visible');
  assert.equal(await page.locator('#th-files').count(), 0, 'the old header button is gone');
  const dockBox = await dock.boundingBox(), termBox = await page.locator('#term').boundingBox();
  assert.ok(dockBox.x >= termBox.x + termBox.width - 2, 'the dock sits to the right of the terminal');
  assert.equal(await page.locator('.fdock-tree').getAttribute('role'), 'tree');
  await settle();
  const openCols = a.cols, openTerm = await termWidth(), openDock = await dockWidth();
  await shoot('dock-open');

  // 2. Ctrl+Alt+E from the terminal collapses it; the terminal gets its space back and the PTY gains columns.
  await page.locator('.xterm').click();
  await page.keyboard.press('Control+Alt+e');
  await page.waitForFunction(() => document.getElementById('files-dock').classList.contains('is-collapsed'));
  await settle();
  const closedTerm = await termWidth();
  assert.ok(closedTerm > openTerm + 150, `the terminal got wider (${openTerm} -> ${closedTerm})`);
  assert.ok(await dockWidth() < 60, 'the dock is a thin strip');
  const deadline = Date.now() + 5000;
  while (a.cols <= openCols && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(a.cols > openCols, `the PTY gained columns when the dock collapsed (${openCols} -> ${a.cols})`);
  const closedCols = a.cols;
  assert.equal(await page.evaluate(() => localStorage.getItem('clideck.filesDock.open')), '0', 'the collapsed state is stored');
  await shoot('dock-collapsed');

  // 3. Ctrl+Alt+E again opens it and puts focus in the tree; the PTY shrinks back.
  await page.keyboard.press('Control+Alt+e');
  await page.waitForFunction(() => !document.getElementById('files-dock').classList.contains('is-collapsed'));
  await page.waitForFunction(() => document.activeElement?.closest('.fdock-tree'));
  await settle();
  assert.ok(Math.abs(await dockWidth() - openDock) < 2, 'the dock is back to its width');
  const deadline2 = Date.now() + 5000;
  while (a.cols >= closedCols && Date.now() < deadline2) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(a.cols < closedCols, `the PTY lost columns when the dock reopened (${closedCols} -> ${a.cols})`);
  // The collapse control and the strip do the same.
  await page.getByRole('button', { name: 'Hide Files' }).click();
  await page.waitForFunction(() => document.getElementById('files-dock').classList.contains('is-collapsed'));
  await page.getByRole('button', { name: 'Show Files' }).click();
  await page.waitForFunction(() => !document.getElementById('files-dock').classList.contains('is-collapsed'));

  // 4. Expand a folder, click the .md, Edit, type, Ctrl+S: the file on disk changes.
  await treeRow('docs').click();
  await treeRow('notes.md').waitFor();
  assert.equal(await treeRow('docs').getAttribute('aria-expanded'), 'true');
  await treeRow('notes.md').click();
  await tab('notes.md').waitFor();
  await page.locator('.md-view').getByText('first paragraph').waitFor();
  assert.ok(await dock.isVisible(), 'the dock stays beside the document');
  await page.locator('.cd-viewer-actions .cv-mode').click();
  await page.locator('.cd-code:not([hidden]) .cm-content').waitFor();
  await page.waitForFunction(() => document.querySelector('.cd-code:not([hidden]) .cv-note')?.textContent.startsWith('Editing'));
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nTYPED IN THE DOCK LANE\n');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('.cd-code:not([hidden]) .cv-note')?.textContent === 'Saved');
  assert.ok(readFileSync(notes, 'utf8').includes('TYPED IN THE DOCK LANE'), 'the file on disk changed');
  await shoot('dock-with-editor');

  // 5. Switching session changes the tree; switching back restores the expanded folder and selection.
  await page.locator(`.row[data-id="${b.id}"]`).click();
  await treeRow('beta-only.txt').waitFor();
  assert.equal(await treeRow('readme.txt').count(), 0, "Alpha's files are gone");
  await page.locator(`.row[data-id="${a.id}"]`).click();
  await treeRow('notes.md').waitFor();
  assert.equal(await treeRow('docs').getAttribute('aria-expanded'), 'true', 'the expanded folder came back');
  assert.equal(await treeRow('notes.md').getAttribute('aria-selected'), 'true', 'and so did the selection');

  // 6. A file created behind the dock's back appears without losing the expansion.
  writeFileSync(join(work, 'docs', 'agent-made.txt'), 'x\n');
  await treeRow('agent-made.txt').waitFor({ timeout: 12000 });
  assert.equal(await treeRow('docs').getAttribute('aria-expanded'), 'true');

  // 7. Context menu: Rename runs through the inline form (no browser dialog).
  await treeRow('readme.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const field = page.locator('.fdock-form input');
  await field.waitFor();
  await page.waitForFunction(() => document.activeElement?.closest('.fdock-form'));
  await field.fill('renamed.txt');
  await page.keyboard.press('Enter');
  await treeRow('renamed.txt').waitFor();
  assert.ok(existsSync(join(work, 'renamed.txt')) && !existsSync(join(work, 'readme.txt')), 'the file was renamed on disk');

  // 7b. Navigating above the session folder: Up shows the parent with the old root selected and open; Alt+ArrowUp
  // does the same from the tree; Session folder comes back.
  const titleText = () => page.locator('.fdock-title').textContent();
  const upButton = page.getByRole('button', { name: 'Up one folder' }), homeButton = page.getByRole('button', { name: 'Session folder' });
  assert.equal(await titleText(), 'work');
  assert.equal(await homeButton.isVisible(), false, 'Session folder is hidden at the session folder');
  await upButton.click();
  await treeRow('other').waitFor();
  assert.equal(await titleText(), dir.split('/').pop(), 'the title is the parent folder');
  assert.equal(await page.locator('.fdock-title').getAttribute('title'), dir, 'the tooltip is the full path');
  assert.equal(await treeRow('work').getAttribute('aria-selected'), 'true', 'the old root is selected');
  assert.equal(await treeRow('work').getAttribute('aria-expanded'), 'true', 'and still open');
  await treeRow('renamed.txt').waitFor();
  assert.equal(await homeButton.isVisible(), true, 'Session folder shows once above it');
  assert.match(await homeButton.getAttribute('title'), /session folder: .*work$/, 'Session folder names where it goes');
  await homeButton.click();
  await treeRow('renamed.txt').waitFor();
  await page.waitForFunction(() => document.querySelector('.fdock-title').textContent === 'work');
  assert.equal(await treeRow('other').count(), 0, 'the parent listing is gone');
  assert.equal(await homeButton.isVisible(), false, 'Session folder hides again');
  await treeRow('docs').click();   // focus the tree (this collapses docs)
  await page.keyboard.press('Alt+ArrowUp');
  await treeRow('other').waitFor();
  assert.equal(await treeRow('work').getAttribute('aria-selected'), 'true', 'Alt+ArrowUp selects the old root too');
  await page.waitForFunction(() => document.activeElement?.closest('.fdock-tree'), null, { timeout: 5000 });
  await homeButton.click();
  await page.waitForFunction(() => document.querySelector('.fdock-title').textContent === 'work');
  await treeRow('renamed.txt').waitFor();

  // 7b. File search: Ctrl+Alt+P focuses the finderField, the fixed skip list hides node_modules until Include, a click
  // previews the hit in a tab, Escape returns to the tree, and the scope chip reaches the folder above.
  mkdirSync(join(work, 'node_modules', 'm'), { recursive: true }); mkdirSync(join(dir, 'find'));
  writeFileSync(join(work, 'zz-finder-main.txt'), 'x\n'); writeFileSync(join(work, 'node_modules', 'm', 'finder-dep.txt'), 'x\n'); writeFileSync(join(dir, 'find', 'finder-up.txt'), 'x\n');
  if (await collapsed()) await page.keyboard.press('Control+Alt+e');
  await page.locator('.xterm').click();
  await page.keyboard.press('Control+Alt+p');
  const finderField = page.locator('.fdock-search-input');
  await waitUntil(() => finderField.evaluate((node) => node === document.activeElement), { label: 'Ctrl+Alt+P to focus the search finderField' });
  await finderField.fill('finder');
  const finderHits = () => page.locator('.fdock-res').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
  await waitUntil(async () => (await finderHits()).length > 0 && /result/.test(await page.locator('.fdock-search-status').innerText()), { label: 'search results' });
  assert.deepEqual(await finderHits(), ['zz-finder-main.txt'], 'node_modules is skipped');
  assert.ok(await page.locator('.fdock-tree').isHidden(), 'the results replace the tree');
  assert.match(await page.locator('.fdock-search-status').innerText(), /Skipped node_modules/);
  await page.locator('.fdock-link', { hasText: 'Include' }).click();
  await waitUntil(async () => (await finderHits()).length === 2, { label: 'node_modules results after Include' });
  assert.ok((await finderHits()).includes('node_modules/m/finder-dep.txt'));
  await page.locator('.fdock-res[aria-label="zz-finder-main.txt"]').click();
  await tab('zz-finder-main.txt').waitFor();
  assert.ok(await finderField.evaluate((node) => node === document.activeElement), 'a click on a result keeps the cursor in the search field');
  await page.locator('.fdock-search-input').press('Escape');
  await page.locator('.fdock-tree').waitFor({ state: 'visible' });
  assert.equal(await finderField.inputValue(), '');
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest?.('.fdock-tree')), 'Escape returns the keyboard to the tree');
  await page.keyboard.press('/');
  await finderField.fill('finder');
  await page.locator('.fdock-chip').click();
  await page.locator('.menu-item', { hasText: 'Parent folder' }).click();
  await waitUntil(async () => (await finderHits()).some((rel) => rel.endsWith('find/finder-up.txt')), { label: 'results from the parent folder' });
  assert.match(await page.locator('.fdock-chip').innerText(), /^in /);
  await finderField.press('Escape');
  await page.locator('.fdock-tree').waitFor({ state: 'visible' });

  // 8. The width is dragged, clamped, and survives a reload along with the open state.
  const handleBox = await page.locator('.fdock-handle').boundingBox();
  const before = await dockWidth();
  await page.mouse.move(handleBox.x + 3, handleBox.y + 200); await page.mouse.down();
  await page.mouse.move(handleBox.x - 77, handleBox.y + 200, { steps: 5 }); await page.mouse.up();
  const dragged = await dockWidth();
  assert.ok(Math.abs(dragged - (before + 80)) < 6, `dragging the handle widened the dock (${before} -> ${dragged})`);
  await page.mouse.move(handleBox.x - 77, handleBox.y + 200); await page.mouse.down();
  await page.mouse.move(2, handleBox.y + 200, { steps: 5 }); await page.mouse.up();
  assert.ok(await dockWidth() <= 560, 'the width is clamped to the maximum');
  await page.locator('.fdock-handle').dblclick();
  assert.ok(Math.abs(await dockWidth() - 280) < 2, 'double-click resets it');
  await page.keyboard.press('Control+Alt+e');   // (focus may be anywhere: the chord is global)
  await page.locator('.fdock-handle').focus().catch(() => {});
  // Closing the tab (not reloading: the unload guard asks first) and opening a new one in the same profile.
  await page.close();
  page = await context.newPage(); watch(page); dock = page.locator('#files-dock');
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${a.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  const stored = await page.evaluate(() => [localStorage.getItem('clideck.filesDock.open'), localStorage.getItem('clideck.filesDock.width')]);
  assert.equal(stored[1], '280');
  assert.equal(await collapsed(), stored[0] === '0', 'the open state survives a reload');

  // 9. On a narrow desktop window, with no saved choice, the dock starts collapsed (nothing is stored until the user chooses).
  const narrow = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const small = await narrow.newPage();
  await small.goto(httpUrl);
  await small.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await small.locator('#files-dock.is-collapsed').waitFor();
  assert.equal(await small.evaluate(() => localStorage.getItem('clideck.filesDock.open')), null, 'a default is not a saved choice');
  await small.keyboard.press('Control+Alt+e');
  await small.locator('#files-dock:not(.is-collapsed)').waitFor();
  await narrow.close();

  assert.deepEqual(dialogs, [], 'no browser dialog opened');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  assert.deepEqual(problems, [], 'no console errors or warnings');
  console.log(`PASS (${process.env.BROWSER || 'chromium'}): Ctrl+Alt+E, tree, edit and save on disk, PTY resizes both ways, session switch, live refresh, context rename, width and state persistence`);
} catch (error) {
  if (process.env.FILES_DOCK_EVIDENCE) await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: join(process.env.FILES_DOCK_EVIDENCE, 'failure.png') }).catch(() => {});
  console.error('console problems:', JSON.stringify(problems), 'errors:', JSON.stringify(errors));
  throw error;
} finally { await browser?.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
