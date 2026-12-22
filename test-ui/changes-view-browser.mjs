// Browser lane: the Changes view in real Chromium / Firefox against a real engine and a real temporary repository.
// Highlighted unified and side-by-side diffs from the lazy @codemirror/merge bundle, collapsed unchanged regions,
// cards, the phone layout (unified only, file list in a drawer), keys that work only inside the view, a live refresh
// that marks a file "Updated" without moving what the reader is looking at, and no write request of any kind.
import { browserType, chromium, firefox, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeChangesRepo, sh } from './changes-fixture.mjs';
const dir = mkdtempSync(join(tmpdir(), 'clideck-changes-browser-'));
const repo = join(dir, 'repo'); mkdirSync(repo); makeChangesRepo(repo);
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: repo, requireProtocol: true });
let browser;
const measureContrastSource = String.raw`() => {
  const parse = (c) => { const m = c.match(/[\d.]+/g).map(Number); if (c.startsWith('color(')) { m[0] *= 255; m[1] *= 255; m[2] *= 255; } return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
  const over = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 });
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const cr = (a, b) => { const x = L(a), y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => { const chain = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.a > 0) chain.push(c); if (c.a === 1) break; } let acc = chain.length && chain[chain.length-1].a === 1 ? chain.pop() : { r: 255, g: 255, b: 255, a: 1 }; while (chain.length) acc = over(chain.pop(), acc); return acc; };
  const out = {};
  const note = (ctx, fg, c, text) => { const o = out[ctx] || (out[ctx] = { n: 0, worst: 99, sample: '', byColor: {} }); o.n++; const k = fg; if (!(k in o.byColor) || c < o.byColor[k]) o.byColor[k] = Math.round(c * 100) / 100; if (c < o.worst) { o.worst = Math.round(c * 100) / 100; o.sample = text.trim().slice(0, 20); } };
  const roots = document.querySelectorAll('.chg-cm .cm-gutterElement, .chg-cm .cm-line, .chg-cm .cm-deletedLine, .chg-patch .chg-p-row, .chg-patch [class*="chg-p-"]');
  const seen = new Set();
  for (const line of roots) {
    if (seen.has(line)) continue; seen.add(line);
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      if (!n.textContent.trim()) continue;
      const el = n.parentElement; if (el.closest('.cm-collapsedLines')) continue;
      const bg = bgOf(el); const fg = parse(getComputedStyle(el).color);
      const inWord = !!el.closest('.cm-changedText, .cm-deletedText, .chg-word');
      const del = !!(el.closest('.cm-merge-a .cm-changedLine') || el.closest('.cm-deletedChunk') || el.closest('.chg-p-del'));
      const add = !!(el.closest('.cm-changedLine') && !del) || !!el.closest('.chg-p-add');
      const patch = !!el.closest('.chg-patch') ? 'patch ' : '';
      const ctx = patch + (inWord ? (del ? 'deleted word' : 'added word') : del ? 'deleted line' : add ? 'added line' : 'plain');
      const c = cr(over(fg, bg), bg);
      note(ctx, [fg.r | 0, fg.g | 0, fg.b | 0].join(','), c, n.textContent);
    }
  }
  return out;
}`;
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')";
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: repo, name: 'Changes fixture', cols: 80, rows: 24, port: server.port }, true);
  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });

  const open = async (context, phone, target = session) => {
    const page = await context.newPage();
    page.errors = []; page.on('pageerror', (error) => page.errors.push(error.message));
    page.writes = []; page.on('request', (request) => { if (request.url().includes('/api/changes') && request.method() !== 'GET') page.writes.push(request.method() + ' ' + request.url()); });
    page.csp = []; page.on('console', (message) => { if (/content security policy|refused to/i.test(message.text())) page.csp.push(message.text()); });
    await page.goto(httpUrl);
    await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
    if (phone) { await page.getByRole('button', { name: 'Sessions', exact: true }).tap(); await page.locator(`.row[data-id="${target.id}"]`).evaluate((el) => el.click()); await settle(500); }
    else await page.locator(`.row[data-id="${target.id}"]`).click();
    await page.waitForFunction(() => document.querySelector('.xterm-screen'));
    if (phone) await page.locator('.mobile-git').evaluate((el) => el.click());
    else { await page.locator('#plugin-actions').click(); await page.getByText('Git changes').first().click(); }
    await page.locator(target === session ? '.chg-root .chg-file' : '.chg-root .chg-repos .chg-repo-row, .chg-root .chg-file').first().waitFor({ timeout: 20000 });
    return page;
  };

  // ── desktop ──
  // 1500 px: with the Files dock open (280 px) the view still has the room for split mode.
  const context = await browser.newContext({ viewport: { width: 1500, height: 850 } });
  const page = await open(context, false);
  await page.locator('.chg-cm .cm-line span').first().waitFor({ timeout: 20000 });
  assert.equal(await page.locator('.chg-root .chg-row').count(), 12, 'every changed file is listed');
  // A deep path shrinks its directory, never the file name (a row built from a real one, with the real styles).
  const deep = await page.evaluate(() => {
    const host = document.querySelector('.chg-root .chg-rows'), row = host.querySelector('.chg-row').cloneNode(true), name = row.querySelector('.chg-name');
    const dir = document.createElement('span'); dir.className = 'chg-dir'; dir.textContent = 'packages/web-app/src/components/settings/panels/appearance/';
    const file = document.createElement('b'); file.textContent = 'LayoutSwitcherPanel.tsx';
    name.replaceChildren(dir, file); host.append(row);
    const n = name.getBoundingClientRect(), f = file.getBoundingClientRect(), d = dir.getBoundingClientRect();
    const out = { nameW: n.width, fileInside: f.left >= n.left - 0.5 && f.right <= n.right + 0.5, fileFull: file.scrollWidth <= file.clientWidth + 1 && f.width > 100, dirShrunk: dir.scrollWidth > d.width + 1 };
    row.remove(); return out;
  });
  assert.deepEqual([deep.fileInside, deep.fileFull, deep.dirShrunk], [true, true, true], 'a deep path keeps the whole file name and shortens the directory ' + JSON.stringify(deep));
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
  // The Files dock shares the width: on a window too narrow for split beside it, the view takes its designed unified-only
  // layout (no toggle, no overflow), and collapsing the dock (Ctrl+Alt+E) gives split back.
  await page.setViewportSize({ width: 1300, height: 850 });
  await page.waitForFunction(() => document.querySelector('.chg-root.narrow'));
  assert.equal(await page.locator('.chg-mode-seg').isVisible(), false, 'unified only beside the open dock on a 1300 px window');
  assert.ok(await page.locator('.chg-root').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'no horizontal overflow beside the dock');
  await page.keyboard.press('Control+Alt+e');
  await page.waitForFunction(() => !document.querySelector('.chg-root.narrow'));
  assert.equal(await page.locator('.chg-mode-seg').isVisible(), true, 'collapsing the dock gives split back');
  await page.keyboard.press('Control+Alt+e');
  await page.setViewportSize({ width: 1500, height: 850 });
  await page.waitForFunction(() => !document.querySelector('.chg-root.narrow'));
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
    const extra = await browser.newContext({ viewport: { width: 1500, height: 850 } });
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

  // ── contrast: every token on every tint (added, deleted, changed words, patch rows, gutters) reaches 4.5:1 in both themes ──
  await page.locator('.chg-seg-btn[data-mode="unified"]').click();
  for (const mode of ['unified', 'split']) {
    await page.locator(`.chg-seg-btn[data-mode="${mode}"]`).click(); await settle(800);
    for (const theme of ['dark', 'light']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme); await settle(300);
      const res = await page.evaluate(`(${measureContrastSource})()`);
      for (const [kind, info] of Object.entries(res)) assert.ok(info.worst >= 4.5, `text on ${kind} reaches 4.5:1 in ${theme} ${mode} (worst ${info.worst}: "${info.sample}")`);
      assert.ok(res['added line'] && res['deleted line'] && res['added word'], 'the contrast check saw added, deleted and changed-word text');
    }
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.locator('.chg-seg-btn[data-mode="unified"]').click(); await settle(500);
  // pure additions are not underlined end to end: a new file has no changed-word marks, a modified line keeps them
  await page.locator('.chg-row', { hasText: 'Toolbar.tsx' }).click(); await settle(800);
  assert.equal(await page.locator('.chg-file[data-path="web/Toolbar.tsx"] .cm-line.chg-pure').count() >= 1, true, 'the lines of a new file are marked as pure additions');
  assert.equal(await page.locator('.chg-file[data-path="web/Toolbar.tsx"] .cm-changedText').evaluateAll((els) => els.every((el) => getComputedStyle(el).boxShadow === 'none')), true, 'no underline on an all-new line');
  await page.locator('.chg-row', { hasText: 'service.py' }).click();
  await page.locator('.chg-file[data-path="src/service.py"] .cm-changedText').first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator('.chg-file[data-path="src/service.py"] .cm-line:not(.chg-pure) .cm-changedText').evaluateAll((els) => els.length > 0 && els.some((el) => getComputedStyle(el).boxShadow !== 'none')), true, 'changed words inside modified lines are still underlined');
  // binary and mode-only files say so instead of +0 −0; an empty side shows no gutter
  assert.match(await page.locator('.chg-row', { hasText: 'assets-logo.png' }).innerText(), /binary/);
  assert.match(await page.locator('.chg-row', { hasText: 'run.sh' }).innerText(), /mode/);
  await page.locator('.chg-seg-btn[data-mode="split"]').click(); await settle(1000);
  await page.locator('.chg-row', { hasText: 'Toolbar.tsx' }).click(); await settle(800);
  assert.equal(await page.locator('.chg-file[data-path="web/Toolbar.tsx"] .cm-mergeViewEditor').first().locator('.cm-gutters').evaluate((el) => getComputedStyle(el).visibility), 'hidden', 'the empty old side of a new file shows no numbered line');
  await page.locator('.chg-seg-btn[data-mode="unified"]').click(); await settle(500);

  // ── fork.20: List / Tree with the real styles and real focus ──
  const live = '.chg-root:not(.pinned)';
  await page.locator(`${live} .chg-view-seg [data-view="tree"]`).click();
  await page.locator(`${live} .chg-dir-row`).first().waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('clideck.changesFileTree')), '1', 'Tree is remembered');
  const indent = await page.evaluate((sel) => {
    const rows = [...document.querySelectorAll(`${sel} .chg-rows > .chg-row`)];
    const at = (depth) => rows.find((r) => r.style.getPropertyValue('--chg-depth') === depth);
    const pad = (el) => el && parseFloat(getComputedStyle(el).paddingLeft);
    const nested = at('1');
    return { top: pad(at('0')), nested: pad(nested), name: nested && nested.querySelector('.chg-name b').textContent, title: nested && nested.title };
  }, live);
  assert.ok(indent.nested >= indent.top + 10 && !indent.name.includes('/') && indent.title.endsWith('/' + indent.name), 'a nested row is indented and names the file only, the path in its tooltip ' + JSON.stringify(indent));
  const firstDir = page.locator(`${live} .chg-dir-row`).first();
  const dirPath = await firstDir.getAttribute('data-dir');
  await firstDir.locator('.chg-dir-btn').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(([sel, d]) => [...document.querySelectorAll(`${sel} .chg-dir-row`)].some((r) => r.dataset.dir === d && r.dataset.collapsed === '1'), [live, dirPath]);
  assert.equal(await page.evaluate((d) => { const a = document.activeElement; return !!a && a.classList.contains('chg-dir-btn') && a.closest('.chg-dir-row').dataset.dir === d && a.getAttribute('aria-expanded') === 'false'; }, dirPath), true, 'Enter closes the folder and the focus stays on its button');
  assert.equal(await page.locator(`${live} .chg-row[data-path^="${dirPath}/"]`).count(), 0, 'the closed folder hides its files');
  await page.keyboard.press('Enter');
  await page.waitForFunction(([sel, d]) => [...document.querySelectorAll(`${sel} .chg-dir-row`)].some((r) => r.dataset.dir === d && r.dataset.collapsed === '0'), [live, dirPath]);
  await page.locator(`${live} .chg-view-seg [data-view="list"]`).click();
  await page.waitForFunction((sel) => !document.querySelector(`${sel} .chg-dir-row`), live);

  // ── fork.20: `clideck changes` (the real CLI, POST /api/changes/open) opens a pinned tab in this page ──
  const { execFile } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/clideck.js', import.meta.url));
  const cli = (args) => new Promise((resolve) => execFile(process.execPath, [bin, 'changes', ...args], { cwd: join(repo, 'src'), env: { PATH: process.env.PATH, HOME: dir, CLIDECK_URL: httpUrl, CLIDECK_SESSION_ID: session.id } },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  await page.locator(`${live} .chg-scroll`).click({ position: { x: 5, y: 5 } });   // the reader is in the live view
  const storedBefore = await page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().filter((k) => !k.startsWith('clideck.groups')).map((k) => [k, localStorage.getItem(k)])));
  const opened = await cli(['--range', 'main...HEAD', '--file', '../README.md', '--split']);
  assert.equal(opened.code, 0, 'the CLI succeeds: ' + opened.stderr);
  assert.match(opened.stdout, /Opened main\.\.\.HEAD .* of repo in the Changes view\./);
  await page.locator('.chg-root.pinned .chg-row').first().waitFor({ timeout: 20000 });
  assert.deepEqual((await page.locator('.chg-root.pinned .chg-row').evaluateAll((rows) => rows.map((r) => r.dataset.path))).sort(), ['README.md', 'config/app.yaml'], 'the pinned tab lists the range');
  assert.match(await page.locator('.chg-root.pinned .chg-pin').innerText(), /repo[\s\S]*main\.\.\.HEAD/, 'the header pill names the repository and the range');
  assert.equal(await page.locator('.chg-root.pinned .chg-scope-seg').isVisible(), false, 'no scope control on the pinned tab');
  assert.equal(await page.locator('.chg-root.pinned .chg-repo-btn').isVisible(), false, 'no repository control on the pinned tab');
  await page.locator('.chg-root.pinned .chg-file[data-path="README.md"] .cm-line').first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator('.chg-group-strip, .cd-group-strip').count() >= 2, true, '--split put the new pinned tab beside the terminal');
  assert.equal(await page.locator(live).isVisible(), true, 'the live tab is still on screen');
  // two narrow views side by side: a closed file drawer stays inside its own view
  const leak = await page.evaluate(() => {
    const r = document.querySelector('.chg-root.pinned').getBoundingClientRect();
    const hit = document.elementFromPoint(r.left - 30, r.top + r.height / 2);
    return { narrow: document.querySelector('.chg-root.pinned').classList.contains('narrow'), inPinned: !!hit && !!hit.closest('.chg-root.pinned') };
  });
  assert.equal(leak.inPinned, false, 'the pinned view\'s closed drawer does not cover its neighbour ' + JSON.stringify(leak));
  assert.equal(await page.evaluate((sel) => !!document.activeElement && !!document.activeElement.closest(sel), live), true, 'the keyboard stayed in the live view');
  const storedAfter = await page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().filter((k) => !k.startsWith('clideck.groups')).map((k) => [k, localStorage.getItem(k)])));
  assert.equal(storedAfter, storedBefore, 'opening for the agent wrote no preference');
  // a pinned diff does not change when the worktree does
  const pinnedRows = await page.locator('.chg-root.pinned .chg-row').count();
  writeFileSync(join(repo, 'README.md'), readFileSync(join(repo, 'README.md'), 'utf8') + '\nworktree only\n');
  await settle(4000);
  assert.equal(await page.locator('.chg-root.pinned .chg-row').count(), pinnedRows, 'the pinned tab does not follow the worktree');
  assert.doesNotMatch(await page.locator('.chg-root.pinned .chg-file[data-path="README.md"]').innerText(), /worktree only/);
  // the engine refuses what a page could send
  const forged = await page.evaluate(async (id) => (await fetch('/api/changes/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: id, commit: 'HEAD' }) })).status, session.id);
  assert.equal(forged, 403, 'a page cannot open the Changes view through the CLI route');
  page.writes = page.writes.filter((w) => !w.startsWith('POST ') || !w.includes('/api/changes/open'));   // the forged one above, refused

  assert.deepEqual(page.errors, [], 'no page errors'); assert.deepEqual(page.csp, [], 'no CSP problems'); assert.deepEqual(page.writes, [], 'no write request');

  // ── repositories: a session in a folder that holds two repositories gets a chooser, a pick, a switch and a restore ──
  const multi = join(dir, 'multi'); mkdirSync(multi);
  for (const name of ['alpha', 'beta']) { const r = join(multi, name); mkdirSync(r); sh(r, 'init', '-q', '-b', 'main'); sh(r, 'config', 'user.name', 'T'); sh(r, 'config', 'user.email', 't@e.invalid'); writeFileSync(join(r, `${name}.txt`), 'one\ntwo\n'); sh(r, 'add', '.'); sh(r, 'commit', '-qm', 'init'); writeFileSync(join(r, `${name}.txt`), `one\n${name} changed\n`); }
  sh(join(multi, 'beta'), 'branch', 'feature/beta');
  const second = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: multi, name: 'Two repos', cols: 80, rows: 24, port: server.port }, true);
  const rcontext = await browser.newContext({ viewport: { width: 1500, height: 850 } });
  const rpage = await open(rcontext, false, second);
  assert.equal(await rpage.locator('.chg-root .chg-empty .chg-repo-row').count(), 2, 'a folder that is not a repository offers its two repositories');
  assert.match(await rpage.locator('.chg-root .chg-empty').innerText(), /not a Git repository/);
  await rpage.locator('.chg-repos-filter').fill('bet');
  assert.equal(await rpage.locator('.chg-root .chg-empty .chg-repo-row').count(), 1, 'the filter narrows the list');
  await rpage.locator('.chg-root .chg-empty .chg-repo-row').click();
  await rpage.locator('.chg-root .chg-file[data-path="beta.txt"] .cm-line').first().waitFor({ timeout: 20000 });
  assert.equal(await rpage.locator('.chg-repo-text').innerText(), 'beta', 'the button names the repository');
  assert.equal(await rpage.locator('.chg-root .chg-row').count(), 1);
  await rpage.locator('.chg-repo-btn').click();
  await rpage.locator('.chg-repos.pop .chg-repo-row').first().waitFor();
  assert.equal(await rpage.locator('.chg-repos.pop .chg-repo-row.current').count(), 1, 'the popover marks the current repository');
  await rpage.keyboard.press('Escape');
  assert.equal(await rpage.locator('.chg-repos.pop').isVisible(), false, 'Escape closes the popover');
  assert.equal(await rpage.evaluate(() => document.activeElement && document.activeElement.classList.contains('chg-repo-btn')), true, 'focus returns to the button');
  await rpage.locator('.chg-repo-btn').click();
  await rpage.locator('.chg-repos.pop .chg-repo-row', { hasText: 'alpha' }).click();
  await rpage.locator('.chg-root .chg-file[data-path="alpha.txt"] .cm-line').first().waitFor({ timeout: 20000 });
  assert.equal(await rpage.locator('.chg-root .chg-file[data-path="beta.txt"]').count(), 0, 'the other repository\'s sections are gone');
  await rpage.reload(); await rpage.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached' });
  await rpage.locator(`.row[data-id="${second.id}"]`).click();
  await rpage.waitForFunction(() => document.querySelector('.xterm-screen'));
  await rpage.locator('#plugin-actions').click(); await rpage.getByText('Git changes').first().click();
  await rpage.locator('.chg-root .chg-file[data-path="alpha.txt"]').waitFor({ timeout: 20000 });
  assert.equal(await rpage.locator('.chg-repo-text').innerText(), 'alpha', 'the pick is restored after a reload');
  assert.deepEqual(rpage.errors, [], 'no page errors'); assert.deepEqual(rpage.writes, [], 'no write request');
  await rcontext.close();
  await context.close();

  // ── phone ──
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, ...(browserType === chromium ? { isMobile: true } : {}) });
  await phone.addInitScript(() => { try { localStorage.setItem('clideck.changesMode', 'split'); localStorage.setItem('clideck.changesFileTree', '1'); } catch {} });
  const small = await open(phone, true);
  await small.locator('.chg-cm .cm-line').first().waitFor({ timeout: 20000 });
  assert.equal(await small.locator('.chg-mode-seg').isVisible(), false, 'no layout toggle on a phone');
  assert.equal(await small.locator('.chg-cm .cm-mergeView').count(), 0, 'unified is forced on a narrow screen even when split is remembered');
  assert.equal(await small.locator('.chg-list').evaluate((el) => el.getBoundingClientRect().right <= 1), true, 'the file list is off-canvas');
  const overflow = await small.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `no horizontal page scroll (${overflow})`);
  await small.locator('.chg-files-btn').evaluate((el) => el.click());
  await small.waitForFunction(() => document.querySelector('.chg-list').getBoundingClientRect().left >= 0);
  assert.equal(await small.locator('.chg-list').evaluate((el) => el.getBoundingClientRect().left >= 0), true, 'the drawer opens');
  const fingers = await small.evaluate(() => [...document.querySelectorAll('.chg-rows > .chg-dir-row, .chg-rows > .chg-row')].map((r) => ({ dir: r.classList.contains('chg-dir-row'), h: Math.round(r.getBoundingClientRect().height) })));
  assert.ok(fingers.some((r) => r.dir) && fingers.every((r) => r.h >= 44), 'in the drawer, folder and file rows of the tree are 44 px: ' + JSON.stringify(fingers.slice(0, 6)));
  assert.equal(await small.locator('.chg-list .chg-view-seg').isVisible(), true, 'the drawer offers List / Tree');
  const segHeights = await small.evaluate(() => [...document.querySelectorAll('.chg-list .chg-view-seg .chg-seg-btn')].map((b) => Math.round(b.getBoundingClientRect().height)));
  assert.ok(segHeights.length === 2 && segHeights.every((h) => h >= 44), 'List / Tree are finger-sized like the rows: ' + JSON.stringify(segHeights));
  await small.locator('.chg-row', { hasText: 'schema.sql' }).evaluate((el) => el.click());
  await small.waitForFunction(() => document.querySelector('.chg-list').getBoundingClientRect().right <= 1);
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
  // the repository chooser is a full-width sheet with finger-sized rows, and focus comes back
  await small.locator('.chg-repo-btn').evaluate((el) => el.click());
  await small.locator('.chg-repos.pop .chg-repo-row').first().waitFor();
  const sheet = await small.evaluate(() => { const s = document.querySelector('.chg-repos.pop').getBoundingClientRect(), r = document.querySelector('.chg-root').getBoundingClientRect(), row = document.querySelector('.chg-repos.pop .chg-repo-row').getBoundingClientRect(); return { full: s.width >= r.width - 1, row: row.height, inert: document.querySelector('.chg-bar').inert }; });
  assert.deepEqual([sheet.full, sheet.row >= 44, sheet.inert], [true, true, true], 'the phone sheet is full width, 44 px rows, with the bar inert: ' + JSON.stringify(sheet));
  await small.locator('.chg-repos-close').evaluate((el) => el.click());
  assert.equal(await small.locator('.chg-repos.pop').isVisible(), false, 'Close dismisses the sheet');
  assert.equal(await small.evaluate(() => document.activeElement && document.activeElement.classList.contains('chg-repo-btn') && !document.querySelector('.chg-bar').inert), true, 'focus returns to the button and the bar is live again');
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
