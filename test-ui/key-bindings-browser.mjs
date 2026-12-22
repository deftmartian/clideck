// Browser lane — keyboard and mouse handling (fork). Real Chromium/Firefox against a real engine:
//  - Ctrl+Shift+C copies the terminal selection and is cancelled; Ctrl+C copies once, then is ^C (agent terminal and side shell)
//  - a second Ctrl+F in the search bar closes it and sends ^F to the program
//  - the remappable Trim & Copy chord (the old bare F8 no longer does it)
//  - a held Ctrl+F opens the search bar once and sends nothing
//  - the dictation key (a stub plugin under the real plugin id, committing through the real draft API) fires from
//    the code editor and its text lands in the agent session's draft; from a side shell it fires nothing and the
//    draft is untouched; typing keys never reach it
//  - middle-click closes a document tab and leaves the terminal alone
//  - the page asks before it unloads while a session is live
import { chromium, firefox, launchBrowser, HeadlessServer, ONBOARDED, assertBundleServed } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'clideck-keys-'));
const work = join(dir, 'work'), stub = join(dir, 'stub-plugins', 'smart-dictation');
mkdirSync(work); mkdirSync(stub, { recursive: true });
// A stand-in for the dictation plugin, under its real id. It asks for the active session and commits a fixed phrase
// into that session's draft through the same host call the real plugin uses, then says where it went.
writeFileSync(join(stub, 'clideck-plugin.json'), JSON.stringify({
  id: 'smart-dictation', name: 'Dictation stub', version: '1.0.0', apiVersion: 1, enabledByDefault: true, description: 'Test stub.',
  settings: [{ key: 'shortcut', label: 'Activation shortcut', type: 'shortcut', default: 'Ctrl+Alt+KeyM' }],
}));
writeFileSync(join(stub, 'client.js'), `let presses = 0;
export async function activate(api) {
  api.registerHotkey(api.getSettings().values.shortcut, async () => {
    presses += 1;
    const session = await api.getActiveSession();
    const accepted = await api.commitTerminalDraft('dictated words ' + presses, { sessionId: session.id });
    api.toast('info', { title: 'Dictation stub', body: 'press ' + presses + ' into ' + session.name + ': ' + accepted });
  });
}
`);
writeFileSync(join(work, 'app.py'), 'print("hello")\n');
writeFileSync(join(work, 'notes.txt'), 'plain notes\n');
const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: work, requireProtocol: true, bundledPluginsDir: join(dir, 'stub-plugins') });
let browser;
const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  server.configStore.update(ONBOARDED);
  const { httpUrl } = await server.listen();
  await assertBundleServed(httpUrl);
  // The program prints what it receives, so a ^C or ^F that reaches it is visible on screen.
  const fixture = "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('SELECT_ME ready\\r\\n');process.stdin.on('data',d=>process.stdout.write('GOT:'+[...d].join(',')+'\\r\\n'))";
  const session = server.startSession({ provider: { id: 'fixture-agent', supportsAsk: false, statusFromActivity: true, activityIdleMs: 30,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: work, name: 'Keys', cols: 100, rows: 24, port: server.port }, true);
  const show = async (name) => {
    const response = await fetch(`${httpUrl}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, path: join(work, name) }) });
    assert.equal(response.status, 200, `show ${name}`);
  };

  browser = await launchBrowser({ args: ['--disable-features=LocalNetworkAccessChecks'] });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  // Record copies instead of touching the real clipboard, and what each keydown's default was by the time it reached the window.
  await context.addInitScript(() => {
    window.__copied = []; window.__keys = [];
    const clipboard = { writeText: async (text) => { window.__copied.push(String(text)); }, readText: async () => '' };
    try { Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => clipboard }); } catch {}
    window.addEventListener('keydown', (e) => { window.__keys.push({ code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, prevented: e.defaultPrevented }); });
  });
  // Keep a handle on every xterm the app builds (the first is the agent terminal): its canvas has no text to read.
  await context.addInitScript(() => {
    window.__terms = [];
    Object.defineProperty(window, 'Terminal', { configurable: true, set(Original) {
      Object.defineProperty(window, 'Terminal', { configurable: true, writable: true, value: class extends Original { constructor(...args) { super(...args); window.__terms.push(this); } } });
    } });
  });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const dialogs = []; page.on('dialog', async (dialog) => { dialogs.push(dialog.type()); await dialog.accept().catch(() => {}); });
  await page.goto(httpUrl);
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('#term-panel .xterm-screen'));
  await settle(800);

  // What the program has printed so far, read from the agent terminal's buffer.
  const screen = () => page.evaluate(() => { const b = window.__terms[0].buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true)).join('\n'); });
  const waitScreen = async (pattern) => { for (let i = 0; i < 50; i++) { if (pattern.test(await screen())) return; await settle(100); } assert.fail(`program never printed ${pattern}: ${JSON.stringify(await screen())}`); };
  const copied = () => page.evaluate(() => window.__copied.slice());
  const lastKey = (code) => page.evaluate((c) => window.__keys.filter((k) => k.code === c).at(-1), code);
  const toasts = () => page.locator('.toast', { hasText: 'Dictation stub' }).count();
  const selectWord = async () => {
    const box = await page.locator('#term .xterm-screen').boundingBox();
    await page.mouse.dblclick(box.x + 30, box.y + 10);   // the first row reads "SELECT_ME ready"
  };
  const focusTerminal = async () => { const box = await page.locator('#term .xterm-screen').boundingBox(); await page.mouse.click(box.x + 400, box.y + box.height - 20); };

  // ── copy chords ─────────────────────────────────────────────────────────────
  await selectWord();
  await page.keyboard.press('Control+Shift+C');
  await settle(200);
  assert.deepEqual(await copied(), ['SELECT_ME'], 'Ctrl+Shift+C copies the selected word');
  assert.equal((await lastKey('KeyC')).prevented, true, 'and the browser default (the DevTools picker) is cancelled');
  assert.ok(!(await screen()).includes('GOT:'), 'nothing was sent to the program');
  await page.keyboard.press('Control+C');
  await settle(300);
  assert.deepEqual(await copied(), ['SELECT_ME', 'SELECT_ME'], 'Ctrl+C with a selection copies too');
  assert.ok(!(await screen()).includes('GOT:'), 'and still sends nothing');
  await page.keyboard.press('Control+C');
  await waitScreen(/GOT:3\b/);   // the second press is ^C

  // ── Trim & Copy: the remappable chord ──────────────────────────────────────────
  await selectWord();
  await page.keyboard.press('F8');
  await settle(300);
  assert.equal((await copied()).length, 2, 'bare F8 is no longer Trim & Copy');
  await selectWord();   // F8 reached the program, which cleared the selection
  await page.keyboard.press('Control+Alt+x');
  await page.waitForFunction(() => window.__copied.length === 3, null, { timeout: 5000 });
  assert.equal((await copied())[2], 'SELECT_ME', 'Ctrl+Alt+X trims and copies');
  assert.match(await page.locator('.th-actions button[aria-label="Trim and copy terminal selection"]').getAttribute('title'), /Trim & Copy \(Ctrl\+Alt\+X\)/, 'the tooltip names the binding');

  // ── Ctrl+F twice ────────────────────────────────────────────────────────────
  await focusTerminal();
  await page.keyboard.press('Control+f');
  const bar = page.locator('.term-search').first();
  await bar.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'term-search-input', 'Ctrl+F focuses the search field');
  await page.keyboard.press('Control+f');
  await bar.waitFor({ state: 'hidden' });
  await waitScreen(/GOT:6\b/);   // ^F reached the program

  // ── a held Ctrl+F opens the bar once: no flapping, no stray ^F ─────────────────────────
  const carets = async () => ((await screen()).match(/GOT:6\b/g) || []).length;
  const caretsBefore = await carets();
  await focusTerminal();
  await page.keyboard.down('Control');
  for (let i = 0; i < 6; i++) await page.keyboard.down('f');   // the first press opens the bar, the rest are auto-repeats
  await page.keyboard.up('f'); await page.keyboard.up('Control');
  await settle(500);
  assert.equal(await bar.isVisible(), true, 'a held Ctrl+F leaves the bar open');
  assert.equal(await carets(), caretsBefore, 'and sends no ^F');
  await page.keyboard.press('Escape');
  await bar.waitFor({ state: 'hidden' });

  // ── dictation key: editor, then side shell ─────────────────────────────────────
  await show('app.py');
  await page.locator('.cd-tab', { hasText: 'app.py' }).waitFor();
  const content = page.locator('.cd-code:not([hidden]) .cm-content');
  await content.waitFor({ timeout: 15000 });
  await content.click();
  await page.keyboard.press('Control+Alt+m');
  await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => /Dictation stub/.test(t.textContent)), null, { timeout: 8000 });
  assert.equal(await toasts(), 1, 'the dictation key fires from the code editor');
  const draftOf = () => page.evaluate((id) => { const raw = localStorage.getItem('clideck.draft.v2:' + id); return raw ? [JSON.parse(raw).text] : []; }, session.id);
  assert.deepEqual(await draftOf(), ['dictated words 1'], "and its text lands in the agent session's draft");
  assert.match(await page.locator('.toast', { hasText: 'Dictation stub' }).first().textContent(), /into Keys: true/);
  assert.equal(await page.locator('.cd-code:not([hidden]) .cm-content').evaluate((n) => n.textContent.includes('m')), false, 'and types nothing into it');
  await page.keyboard.press('m');
  await settle(200);
  assert.equal(await toasts(), 1, 'a plain m is not a dictation key');
  await page.keyboard.press('Control+f');
  await settle(200);
  assert.ok(await page.locator('.cd-code:not([hidden]) .cm-search').count() > 0, "the editor keeps its own Ctrl+F");
  await page.keyboard.press('Escape');
  await page.locator('#th-side-shell').click();
  await page.locator('.cd-tab', { hasText: 'Shell 1' }).waitFor();
  await page.locator('.side-term .xterm-screen').waitFor();
  await settle(800);
  const sideBox = await page.locator('.side-term .xterm-screen').boundingBox();
  await page.mouse.click(sideBox.x + 30, sideBox.y + 10);
  const before = await toasts();
  await page.keyboard.press('Control+Alt+m');
  await settle(1000);
  assert.equal(await toasts(), before, 'the dictation key fires nothing from a side shell');
  assert.equal(await page.locator('.toast', { hasText: 'Dictation works in the agent terminal' }).count() >= 1, true, 'and says where dictation works');
  assert.deepEqual(await draftOf(), ['dictated words 1'], 'and the agent draft is untouched');
  await page.keyboard.press('Control+f');
  await page.locator('.side-term .term-search').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  // Copy chords in a side shell, in a real browser: Ctrl+Shift+C copies and is cancelled, Ctrl+C copies and clears.
  await page.mouse.click(sideBox.x + 30, sideBox.y + 10);
  await page.evaluate(() => window.__terms[1].selectAll());
  const copiedBefore = (await copied()).length;
  await page.keyboard.press('Control+Shift+C');
  await settle(300);
  assert.equal((await copied()).length, copiedBefore + 1, 'Ctrl+Shift+C copies from a side shell');
  assert.equal((await lastKey('KeyC')).prevented, true, 'and the DevTools picker is cancelled there too');
  assert.equal(await page.evaluate(() => window.__terms[1].hasSelection()), true, 'Ctrl+Shift+C keeps the selection');
  await page.keyboard.press('Control+C');
  await page.waitForFunction(() => !window.__terms[1].hasSelection(), null, { timeout: 5000 });
  assert.equal((await copied()).length, copiedBefore + 2, 'Ctrl+C copies once and clears the selection');

  // ── middle-click closes a tab; the terminal is not a tab ─────────────────────────
  await show('notes.txt');
  const notes = page.locator('.cd-tab', { hasText: 'notes.txt' });
  await notes.waitFor();
  await notes.click({ button: 'middle' });
  await notes.waitFor({ state: 'detached' });
  assert.ok(await page.locator('.cd-tab', { hasText: 'app.py' }).count() === 1, 'only the clicked tab closed');
  await page.locator('.cd-tab', { hasText: 'Terminal' }).first().click({ button: 'middle' });
  await settle(200);
  assert.ok(await page.locator('.cd-tab', { hasText: 'Terminal' }).count() >= 1, 'the Terminal tab stays');
  const shellTab = page.locator('.cd-tab', { hasText: 'Shell 1' });
  await shellTab.click({ button: 'middle' });
  await shellTab.waitFor({ state: 'detached' });

  // ── unload guard ─────────────────────────────────────────────────────────────
  await page.mouse.click(300, 400);   // the browser only prompts after a user gesture
  dialogs.length = 0;
  await page.close({ runBeforeUnload: true });
  for (let i = 0; i < 30 && !dialogs.length; i++) await settle(100);
  assert.ok(dialogs.includes('beforeunload'), 'closing the page with a live session asks first');
  assert.deepEqual(errors, [], 'no page errors');
  console.log(`PASS ${process.env.BROWSER === 'firefox' ? 'firefox' : 'chromium'}: Ctrl+Shift+C and Ctrl+C copy once, Trim & Copy remapped off F8, Ctrl+F twice and held, dictation text landing in the agent draft from the editor and nowhere from a side shell, middle-click close, unload guard`);
} finally {
  await browser?.close().catch(() => {});
  await server.close?.().catch?.(() => {});
  rmSync(dir, { recursive: true, force: true });
}
