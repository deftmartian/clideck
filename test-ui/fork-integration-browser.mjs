// Browser lane: the phone UI end to end against a real engine. A multiline prompt is sent once, the browser
// terminal never answers a terminal query (the engine's headless terminal does, exactly once, live and after a
// refresh), the desktop layout widens the PTY, and the Trim & Copy chord and toolbar copy the xterm selection.
import assert from 'node:assert/strict';
import { browserType, connected, isChromium, runLane, waitUntil } from './browser-harness.mjs';

await runLane(async (lane) => {
  const dir = lane.tempDir('clideck-browser-port-');
  const { server, httpUrl } = await lane.server(dir);
  // The fixture prints an XTVERSION query (plus a visible marker) each time it is sent "Q<n>", so a query is
  // emitted on demand, after the page is attached, instead of on a timer that races the browser.
  const fixture = `process.stdin.setRawMode(true);process.stdin.resume();
process.stdout.write(Array.from({length:180},(_,i)=>'fixture row '+i+'\\r\\n').join(''));
process.stdin.on('data',d=>{const m=/Q(\\d+)/.exec(String(d));if(m)process.stdout.write('\\x1b[>0q ASKED-'+m[1]+'\\r\\n');});`;
  const session = server.startSession({ provider: { id: 'shell', supportsAsk: false, statusFromActivity: true, activityIdleMs: 50,
    createLaunch: () => ({ command: process.execPath, args: ['-e', fixture] }) }, cwd: dir, name: 'Mobile fixture', cols: 40, rows: 30, port: server.port }, true);
  const inputs = [];
  const write = session.terminal.write.bind(session.terminal);
  session.terminal.write = (data) => { inputs.push(data); write(data); };
  const replies = () => inputs.filter((s) => s.includes('xterm.js(')).length;

  const instrument = () => {
    window.copiedSelections = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => window.copiedSelections.push(text) } });
    window.__terms = [];
    const Original = window.Terminal;
    const track = (Base) => class extends Base { constructor(...args) { super(...args); window.__terms.push(this); } };
    if (Original) window.Terminal = track(Original);
    else Object.defineProperty(window, 'Terminal', { configurable: true, set(value) { Object.defineProperty(window, 'Terminal', { configurable: true, writable: true, value: track(value) }); } });
  };
  const browser = await lane.browser();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, ...(isChromium && { isMobile: true }), hasTouch: true });
  let page = await phone.newPage();
  await page.addInitScript(instrument);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const screenText = () => page.evaluate(() => window.__terms.map((t) => { const b = t.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true)).join('\n'); }).join('\n'));
  const composer = page.getByRole('textbox', { name: 'Prompt', exact: true });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  // Everything the browser sends goes down one ordered socket, so once a marker typed in the page has reached the
  // PTY, any reply the browser terminal made earlier has too: a count taken after it cannot miss a late answer.
  const barrier = async (marker) => {
    await composer.fill(marker);
    await send.click();
    await waitUntil(() => inputs.some((s) => s.includes(marker)), { label: `${marker} to reach the PTY` });
  };
  const askAndExpectOneReply = async (n, expectedReplies) => {
    write(`Q${n}`);
    await waitUntil(() => replies() >= expectedReplies, { label: `the engine to answer query ${n}` });
    await waitUntil(async () => (await screenText()).includes(`ASKED-${n}`), { label: `the page to render query ${n}` });
    await barrier(`barrier-${n}-${Date.now()}`);
    assert.equal(replies(), expectedReplies, `query ${n}: only the engine's headless terminal answered, the browser terminal stayed silent`);
  };

  await page.goto(httpUrl);
  await connected(page);
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  await composer.waitFor();

  await composer.fill('first line\nsecond line');
  const before = inputs.length;
  await send.click();
  await page.waitForFunction(() => document.querySelector('#mobile-composer-text').value === '');
  await waitUntil(() => inputs.slice(before).some((s) => s.includes('first line')), { label: 'the multiline prompt to reach the PTY' });
  await barrier('after-multiline');   // anything a duplicate send would have added has arrived by now
  const submitted = inputs.slice(before).filter((s) => s.includes('first line'));
  assert.equal(submitted.length, 1, 'multiline prompt sent exactly once');
  assert.match(submitted[0], /first line[\s\S]*second line[\s\S]*\r$/);

  await askAndExpectOneReply(1, 1);
  await page.reload();
  await connected(page);
  await composer.waitFor();
  await waitUntil(async () => (await screenText()).includes('ASKED-1'), { label: 'the refreshed page to replay the first query' });
  await barrier(`barrier-replay-${Date.now()}`);
  assert.equal(replies(), 1, 'replaying history after a refresh made no further reply');
  await askAndExpectOneReply(2, 2);

  await page.getByRole('button', { name: 'Session actions', exact: true }).click();
  await page.getByRole('combobox', { name: 'Interface mode' }).selectOption('desktop');
  // The desktop half runs in a fresh context that keeps the saved interface mode but not Chromium's mobile
  // emulation. Under that emulation the visual viewport can be zoomed and panned (measured: scale 1.89, offset up to
  // 601 px) after the resize, and Playwright then clicks coordinates that land on a different element: the
  // intermittent "<div class=th-id> intercepts pointer events" timeout on the toolbar button.
  const saved = await phone.storageState();
  await phone.close();
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 900 }, storageState: saved });
  page = await desktop.newPage();
  await page.addInitScript(instrument);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(httpUrl);
  await connected(page);
  await page.locator(`.row[data-id="${session.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen'));
  await waitUntil(() => session.cols > 80, { timeout: 5000, label: `the desktop layout to widen the PTY beyond its mobile width (${session.cols})` });
  await waitUntil(async () => (await screenText()).includes('fixture row'), { label: 'the desktop page to show the session output' });
  const screen = await page.locator('.xterm-screen').boundingBox();
  await page.mouse.move(screen.x + 2, screen.y + 8);
  await page.mouse.down();
  await page.mouse.move(screen.x + 220, screen.y + 42, { steps: 12 });
  await page.mouse.up();
  const beforeTrim = inputs.length;
  await page.keyboard.press('Control+Alt+x');
  await page.waitForFunction(() => window.copiedSelections.length === 1, {}, { timeout: 3000 });
  const copied = await page.evaluate(() => window.copiedSelections[0]);
  assert.match(copied, /fixture row/, 'Trim & Copy chord copies the actual xterm selection');
  assert.ok(copied.split('\n').every((line) => line === line.trimEnd()), 'Trim & Copy chord removes terminal padding');
  assert.equal(inputs.slice(beforeTrim).join(''), '', 'Trim & Copy chord must not reach the running agent');
  await page.getByRole('button', { name: 'Trim and copy terminal selection', exact: true }).click();
  await page.waitForFunction(() => window.copiedSelections.length === 2);
  assert.equal(await page.evaluate(() => window.copiedSelections[1]), copied, 'toolbar copies the same preserved selection');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log(`PASS (${browserType.name()}): the phone UI sends multiline input once, answers each terminal query once (live and after a refresh), widens the PTY on desktop, and Ctrl+Alt+X and the toolbar copy the terminal selection`);
});
