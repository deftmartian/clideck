import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { browserType, launchBrowser, isChromium } from './browser-harness.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = new URL('../', import.meta.url);
const server = createServer((req, res) => {
  if (req.url === '/xterm.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(readFileSync(process.env.XTERM_JS || require.resolve('@xterm/xterm'))); }
  else if (req.url === '/terminal-shared.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(readFileSync(new URL('public/js/terminal-shared.js', root))); }
  else res.end('<!doctype html><div id="term"></div><script src="/xterm.js"></script>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  for (const state of ['new session', 'refreshed session']) {
    if (state === 'refreshed session') await page.reload();
    const result = await page.evaluate(async () => {
      const { createXterm } = await import('/terminal-shared.js');
      const queries = '\x1b[>0q\x1b[6n\x1b[5n\x1b[?6n\x1b[c\x1b[>c\x1b[=c\x1b[?2026$p\x1b[4$p\x1b[?u\x1bP$qm\x1b\\\x1b]11;?\x07\x1b]4;1;?\x1b\\';
      const run = async (silence) => {
        // The silenced terminal is the app's own: built by createXterm, the only place that silences it.
        const terminal = silence ? createXterm({ cols: 80, rows: 24 }) : new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
        terminal.open(document.getElementById('term'));
        const emitted = [];
        terminal.onData(s => emitted.push(s));
        const write = s => new Promise(resolve => terminal.write(s, resolve));
        await write('ready\r\n' + queries);
        await write(queries); // the same queries present in replayed raw history
        terminal.input('actual user input');
        // Shift+F3 is ESC [ 1 ; 2 R: the same bytes as a cursor-position report at row 1, column 2.
        terminal.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', keyCode: 114, shiftKey: true, bubbles: true }));
        // A colour set (not a query) must still take effect.
        await write('\x1b]11;rgb:12/34/56\x07');
        const background = terminal._core?._themeService?.colors?.background?.css;
        terminal.dispose();
        document.getElementById('term').replaceChildren();
        return { emitted, background };
      };
      return { plain: await run(false), silenced: await run(true) };
    });
    assert.ok(result.plain.emitted.length >= 8, `${state}: negative control: an unsilenced xterm answers the queries (${result.plain.emitted.length})`);
    assert.deepEqual(result.silenced.emitted, ['actual user input', '\x1b[1;2R'], `${state}: no query is answered; user input and Shift+F3 are sent`);
    if (result.silenced.background) assert.equal(result.silenced.background, '#123456', `${state}: setting a colour still works`);
    console.log(`PASS: ${state}: the browser terminal answers no query, and Shift+F3 is not mistaken for a cursor report`);
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
