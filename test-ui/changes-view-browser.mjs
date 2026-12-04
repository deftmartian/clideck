// Browser lane: the Changes view in real Chromium / Firefox against a real engine and a real temporary repository.
// Highlighted unified and side-by-side diffs from the lazy @codemirror/merge bundle, collapsed unchanged regions,
// cards, the phone layout (unified only, file list in a drawer), keys that work only inside the view, a live refresh
// that marks a file "Updated" without moving what the reader is looking at, and no write request of any kind.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox } from 'playwright-core';
import { makeChangesRepo, sh } from './changes-fixture.mjs';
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
  assert.ok(await page.locator('.chg-s-R').count() >= 1 && await page.locator('.chg-s-D').count() >= 1 && await page.locator('.chg-s-new').count() >= 1, 'M/A/D/R and untracked badges');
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
  await page.waitForFunction((n) => document.querySelectorAll('.chg-file[data-path="src/service.py"] .cm-line').length > n, before, { timeout: 5000 }).catch(() => {});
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
  // no click and no manual focus: opening the tab must already have put focus inside the view
  assert.equal(await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest('.chg-root')), true, 'focus is inside the view as soon as the tab opens');
  const top = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  await page.keyboard.press(']'); await settle(200);
  const afterNext = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  assert.ok(afterNext > top, 'a next-hunk key moves the view');
  await page.keyboard.press('['); await settle(200);
  assert.ok(await page.locator('.chg-scroll').evaluate((el) => el.scrollTop) < afterNext, 'a previous-hunk key moves back');
  const beforeFile = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  await page.keyboard.press('Alt+ArrowDown'); await settle(300);
  const afterFile = await page.locator('.chg-scroll').evaluate((el) => el.scrollTop);
  assert.notEqual(afterFile, beforeFile, 'Alt+Down moves to another file');
  await page.locator('.chg-next-hunk').click(); await settle(300);
  assert.notEqual(await page.locator('.chg-scroll').evaluate((el) => el.scrollTop), afterFile, 'the next-hunk button moves the view');
  assert.equal(await page.locator('.chg-cm .cm-content[contenteditable="true"]').count(), 0, 'the diff text is not editable');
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
  // visiting the file clears its Updated mark
  await page.locator('.chg-row', { hasText: 'main.go' }).click(); await settle(300);
  assert.equal(await page.locator('.chg-file[data-path="cmd/tool/main.go"] .chg-updated').isVisible(), false, 'the Updated mark clears once the file is visited');

  // ── split mode: a jump holds, a live refresh holds, and the two panes stay aligned ──
  await page.locator('.chg-seg-btn[data-mode="split"]').click();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-mergeView').waitFor({ timeout: 10000 });
  await settle(1200);
  const scrollOf = () => page.locator('.chg-scroll').evaluate((el) => Math.round(el.scrollTop));
  for (let trial = 0; trial < 3; trial++) {
    await page.locator('.chg-scroll').evaluate((el, f) => { el.scrollTop = el.scrollHeight * f; }, trial === 1 ? 0.2 : 0.5);
    await settle(900);
    const mid = await scrollOf();
    await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const jumped = await scrollOf();
    await settle(1000);
    const held = await scrollOf();
    assert.ok(held >= jumped - 40 && held > mid + 200, `split mode: a jump to the end holds (mid ${mid}, jump ${jumped}, after ${held})`);
    await settle(500);
    assert.ok(Math.abs(await scrollOf() - held) <= 2, 'split mode: the position stays put once content has settled');
  }
  const alignment = () => page.evaluate(() => {
    const out = [];
    for (const file of document.querySelectorAll('.chg-file')) {
      const editors = file.querySelectorAll('.cm-mergeViewEditor');
      if (editors.length !== 2) continue;
      const grab = (e) => { const all = [...e.querySelectorAll('.cm-line:not(.cm-changedLine)')].filter((l) => l.textContent.trim()); /* unchanged lines: a changed block is only top-aligned */ const seen = new Map(); for (const l of all) seen.set(l.textContent, (seen.get(l.textContent) || 0) + 1); return new Map(all.filter((l) => seen.get(l.textContent) === 1).map((l) => [l.textContent, l.getBoundingClientRect().top])); };   // only lines that are unique in their pane can be matched across panes
      const a = grab(editors[0]), b = grab(editors[1]);
      let worst = 0, n = 0;
      for (const [text, y] of a) if (b.has(text)) { n++; worst = Math.max(worst, Math.abs(y - b.get(text))); }
      out.push({ path: file.dataset.path, n, worst });
    }
    return out;
  });
  for (let round = 0; round < 4; round++) {
    await page.locator('.chg-seg-btn[data-mode="unified"]').click(); await settle(300);
    await page.locator('.chg-seg-btn[data-mode="split"]').click(); await settle(300);
    await page.locator('.chg-row', { hasText: 'ratelimit.rs' }).click(); await settle(1500);
    const rows = await alignment();
    const rename = rows.find((r) => r.path === 'src/ratelimit.rs');
    assert.ok(rename && rename.n >= 5, 'the renamed file is shown side by side');
    for (const r of rows) assert.ok(r.worst <= 1.5, `split panes line up in ${r.path} (off by ${r.worst}px, round ${round})`);
  }
  // a live refresh in split mode holds the place too
  await page.locator('.chg-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight * 0.55; }); await settle(900);
  const splitAnchor = await page.evaluate(() => {
    const box = document.querySelector('.chg-scroll').getBoundingClientRect();
    const file = [...document.querySelectorAll('.chg-file')].find((el) => el.getBoundingClientRect().bottom > box.top + 200);
    return { path: file.dataset.path, offset: file.getBoundingClientRect().top - box.top, top: Math.round(document.querySelector('.chg-scroll').scrollTop) };
  });
  writeFileSync(join(repo, 'cmd/tool/main.go'), readFileSync(join(repo, 'cmd/tool/main.go'), 'utf8') + '// split refresh one\n// split refresh two\n// split refresh three\n');
  await page.waitForFunction(() => /split refresh three/.test(document.querySelector('.chg-file[data-path="cmd/tool/main.go"]').innerText), null, { timeout: 12000 });
  await settle(1000);
  const splitAfter = await page.evaluate((path) => {
    const box = document.querySelector('.chg-scroll').getBoundingClientRect();
    return document.querySelector(`.chg-file[data-path="${path}"]`).getBoundingClientRect().top - box.top;
  }, splitAnchor.path);
  assert.ok(Math.abs(splitAfter - splitAnchor.offset) <= 3, `split mode: the place held across a live refresh (${splitAnchor.offset} -> ${splitAfter})`);
  await page.locator('.chg-seg-btn[data-mode="unified"]').click(); await settle(500);

  // ── a merge conflict is one row, marked U, with a plain card in Staged ──
  const blob = (text) => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).trim();
  const [b1, b2, b3] = [blob('a\nb\nc\n'), blob('a\nours\nc\n'), blob('a\ntheirs\nc\n')];
  execFileSync('git', ['update-index', '--index-info'], { cwd: repo, input: `100644 ${b1} 1\tconflict.txt\n100644 ${b2} 2\tconflict.txt\n100644 ${b3} 3\tconflict.txt\n` });
  writeFileSync(join(repo, 'conflict.txt'), 'a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\nc\n');
  await page.locator('.chg-row[data-path="conflict.txt"]').waitFor({ timeout: 12000 });
  assert.equal(await page.locator('.chg-row[data-path="conflict.txt"]').count(), 1, 'a conflicted file is listed once');
  assert.equal(await page.locator('.chg-row[data-path="conflict.txt"] .chg-badge').innerText(), 'U');
  await page.locator('.chg-row[data-path="conflict.txt"]').click();
  await page.locator('.chg-file[data-path="conflict.txt"] .cm-line').first().waitFor({ timeout: 15000 });
  assert.match(await page.locator('.chg-file[data-path="conflict.txt"]').innerText(), /Merge conflict/);
  await page.locator('.chg-seg-btn[data-scope="staged"]').click();
  await page.locator('.chg-row[data-path="conflict.txt"]').waitFor({ timeout: 12000 });
  await page.locator('.chg-file[data-path="conflict.txt"]').waitFor();
  await page.waitForFunction(() => /unresolved merge conflict/.test(document.querySelector('.chg-file[data-path="conflict.txt"]').innerText), null, { timeout: 12000 });
  assert.doesNotMatch(await page.locator('.chg-file[data-path="conflict.txt"]').innerText(), /Couldn’t load|could not be read/, 'Staged shows a conflict card, not an error');
  await page.locator('.chg-seg-btn[data-scope="uncommitted"]').click();
  execFileSync('git', ['rm', '-q', '--cached', '--', 'conflict.txt'], { cwd: repo }); rmSync(join(repo, 'conflict.txt'));

  // ── a flood of untracked files: the view opens, lists 2000 at most and says how many it left out ──
  mkdirSync(join(repo, 'flood'));
  for (let i = 0; i < 2300; i++) writeFileSync(join(repo, 'flood', `n${String(i).padStart(4, '0')}.txt`), 'x\n');
  await page.locator('.chg-notice').filter({ hasText: /\d+ more untracked files/ }).waitFor({ timeout: 20000 });
  assert.ok(await page.locator('.chg-row').count() <= 2000 + 20, 'no more than 2000 untracked files are listed');
  rmSync(join(repo, 'flood'), { recursive: true, force: true });
  await page.locator('.chg-notice').waitFor({ state: 'hidden', timeout: 20000 });

  // ── concurrency: two more windows open the same view at once; no section ends in an error, and each window keeps to three file requests ──
  const crowd = await Promise.all([0, 1].map(async () => {
    const extra = await browser.newContext({ viewport: { width: 1300, height: 850 } });
    const tab = await open(extra, false);
    let live = 0, peak = 0;
    tab.on('request', (r) => { if (r.url().includes('/api/changes/file')) { live++; peak = Math.max(peak, live); } });
    const done = () => { if (live > 0) live--; };
    tab.on('requestfinished', (r) => { if (r.url().includes('/api/changes/file')) done(); }); tab.on('requestfailed', (r) => { if (r.url().includes('/api/changes/file')) done(); });
    return { extra, tab, peak: () => peak };
  }));
  await settle(3000);
  for (const { tab, peak, extra } of crowd) {
    assert.equal(await tab.locator('.chg-retry').count(), 0, 'no section is left showing a retry button');
    assert.ok(peak() <= 3, 'a window has at most three file requests out at once (saw ' + peak() + ')');
    await extra.close();
  }

  assert.deepEqual(page.errors, [], 'no page errors'); assert.deepEqual(page.csp, [], 'no CSP problems'); assert.deepEqual(page.writes, [], 'no write request');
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
  // the toolbar is one row of finger-sized controls, and the code does not raise a keyboard
  const bar = await small.evaluate(() => {
    const barEl = document.querySelector('.chg-bar'); const r = barEl.getBoundingClientRect();
    const controls = [...barEl.querySelectorAll('button, select')].filter((el) => el.offsetParent).map((el) => { const b = el.getBoundingClientRect(); return { h: Math.round(b.height), w: Math.round(b.width), top: Math.round(b.top) }; });
    return { height: Math.round(r.height), controls, rows: new Set(controls.map((c) => c.top)).size };
  });
  assert.equal(bar.rows, 1, 'the phone toolbar is a single row (' + JSON.stringify(bar) + ')');
  assert.ok(bar.height <= 60, 'the toolbar is no taller than one row (' + bar.height + ')');
  assert.ok(bar.controls.every((c) => c.h >= 40 && c.w >= 40), 'every toolbar control is at least 40 px: ' + JSON.stringify(bar.controls));
  assert.equal(await small.locator('.chg-cm .cm-content[contenteditable="true"]').count(), 0, 'the diff text is not editable on a phone');
  await small.locator('.chg-cm .cm-line').nth(2).tap(); await settle(300);
  assert.equal(await small.evaluate(() => { const a = document.activeElement; return !!a && (a.isContentEditable || a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type !== 'button')); }), false, 'tapping code focuses nothing that raises a keyboard');
  assert.equal(await small.locator('.chg-cm .cm-content').first().evaluate((el) => getComputedStyle(el).whiteSpace !== 'pre'), true, 'lines wrap by default on a phone');
  assert.deepEqual(small.errors, [], 'no page errors on the phone');
  await phone.close();
  console.log('PASS: changes view (' + (browserType === firefox ? 'firefox' : 'chromium') + ')');
} finally {
  await browser?.close();
  await server.close?.();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
