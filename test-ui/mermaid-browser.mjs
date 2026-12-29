// Browser lane: the mermaid bundle the engine serves (dist/public/vendor/mermaid.js, built through esbuild) renders
// real diagrams in Chromium, or Firefox with BROWSER=firefox, and blocks hostile markup/links in strict mode. Also
// pins what ships: the esbuild bundle matches the lockfile's mermaid version without legacy prebuilt DOMPurify 3.4.12.
// No server and no ports: the page's own origin is served by request interception and everything else is aborted.
import { browserType, firefox, launchBrowser, root } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const pub = join(root, 'public');
const bundle = join(root, 'dist', 'public', 'vendor', 'mermaid.js');
assert.ok(existsSync(bundle), 'run npm run build:client first');

const source = readFileSync(bundle, 'utf8');
const locked = JSON.parse(readFileSync(join(root, 'node_modules', 'mermaid', 'package.json'), 'utf8')).version;
assert.ok(source.includes(`"${locked}"`) && source.includes('window.mermaid='), `bundle embeds mermaid ${locked}`);
assert.ok(!source.includes('3.4.12'), 'bundle does not embed the old prebuilt DOMPurify 3.4.12');

const DIAGRAMS = {
  flowchart: 'flowchart LR\n  A[Alpha start] --> B{Beta check}\n  B -->|yes| C[Gamma done]',
  sequence: 'sequenceDiagram\n  Alice->>Bob: Hello Bob\n  Bob-->>Alice: Hi Alice',
  pie: 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85',
  hostile: 'flowchart LR\n  A["<img src=x onerror=window.__xssMermaid=1>"] --> B["<script>window.__xssMermaid=2</script>"]\n  click A call window.__xssMermaid()',
  hostileLinks: 'flowchart LR\n  A["[evil](javascript:window.__xssMermaid=3)"] --> B["<a href=\'javascript:window.__xssMermaid=4\'>click</a>"]\n  click A "javascript:window.__xssMermaid=5"',
};
const EXPECT = { flowchart: ['Alpha start', 'Gamma done'], sequence: ['Hello Bob'], pie: ['Dogs'], hostile: [], hostileLinks: [] };

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://clideck.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><body></body>' });
    const file = url.pathname === '/vendor/mermaid.js' ? bundle : join(pub, url.pathname);
    if (!(file === bundle || file.startsWith(pub + '/')) || !existsSync(file)) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/plain; charset=utf-8', body: readFileSync(file) });
  });
  await page.goto('http://clideck.test/');
  const result = await page.evaluate(async (diagrams) => {
    const { mermaidEl } = await import('/js/ui/content-renderers.js');
    const out = {};
    for (const [name, text] of Object.entries(diagrams)) {
      const failures = [];
      const box = mermaidEl(text, { onError: (message) => failures.push(message) });
      document.body.appendChild(box);
      const until = Date.now() + 20000;
      while (!box.querySelector('svg') && !failures.length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      const all = [...box.querySelectorAll('*')];
      const hrefs = [...box.querySelectorAll('[href], [xlink\\:href]')].map((el) => el.getAttribute('href') || el.getAttribute('xlink:href') || '');
      out[name] = { svg: Boolean(box.querySelector('svg')), failures, text: box.textContent,
        handlers: all.filter((e) => [...e.attributes].some((a) => a.name.toLowerCase().startsWith('on'))).length,
        scripts: box.querySelectorAll('script, iframe, object, embed, img[onerror], foreignObject').length,
        jsHrefs: hrefs.filter((h) => /^\s*javascript:/i.test(h)).length,
        shapes: box.querySelectorAll('svg rect, svg path, svg polygon, svg circle').length };
    }
    await Promise.all([...document.images].filter((img) => !img.complete).map((img) => new Promise((resolve) => { img.addEventListener('load', resolve); img.addEventListener('error', resolve); })));   // blocked loads have failed, so any injected onerror has fired
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { out, flags: Object.keys(window).filter((k) => k.startsWith('__xss')), strict: typeof window.mermaid?.render };
  }, DIAGRAMS);

  assert.equal(result.strict, 'function', 'window.mermaid is set by the classic script');
  assert.deepEqual(result.flags, [], 'no injected script ran');
  for (const name of ['flowchart', 'sequence', 'pie']) {
    const got = result.out[name];
    assert.deepEqual(got.failures, [], `${name}: no render failure`);
    assert.ok(got.svg && got.shapes > 0, `${name}: drew an svg with shapes`);
    for (const word of EXPECT[name]) assert.ok(got.text.includes(word), `${name}: shows "${word}"`);
  }
  for (const name of ['hostile', 'hostileLinks']) {
    const got = result.out[name];
    assert.equal(got.handlers, 0, `${name}: no on* attribute survives`);
    assert.equal(got.scripts, 0, `${name}: no script, iframe, foreignObject or onerror image`);
    assert.equal(got.jsHrefs, 0, `${name}: no javascript: href survives`);
  }
  assert.deepEqual(errors, [], 'no page errors');
  console.log(`PASS mermaid browser lane (${browserType.name()}): 3 diagram types drawn, strict mode verified, mermaid ${locked} shipped`);
} finally { await browser.close(); }
