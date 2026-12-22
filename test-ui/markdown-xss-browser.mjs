// Browser lane — markdown preview XSS in a real engine (Chromium, or Firefox with BROWSER=firefox). Renders the
// hostile cases through the real public/js/ui/content-renderers.js into a real DOM, lets images fail to load, and
// asserts nothing executed, no element carries an on* attribute, and the attribute values are what was written.
// No server and no ports: the page's own origin is served by request interception and everything else is aborted.
import { browserType, firefox, launchBrowser, root } from './browser-harness.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { XSS_CASES } from './fixtures/markdown-xss-cases.mjs';

const pub = join(root, 'public');
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  page.errors = []; page.on('pageerror', (error) => page.errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://clideck.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
    const file = join(pub, url.pathname);
    if (!file.startsWith(pub + '/') || !existsSync(file)) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : 'text/plain', body: readFileSync(file) });
  });
  await page.goto('http://clideck.test/');
  const result = await page.evaluate(async (cases) => {
    const { renderMarkdown } = await import('/js/ui/content-renderers.js');
    const out = [];
    for (const c of cases) {
      const node = renderMarkdown(c.md);
      document.body.appendChild(node);
      const all = [...node.querySelectorAll('*')];
      out.push({
        name: c.name,
        handlers: all.filter((e) => [...e.attributes].some((a) => a.name.toLowerCase().startsWith('on'))).map((e) => e.outerHTML.slice(0, 200)),
        tags: all.map((e) => e.tagName.toLowerCase()),
        imgs: [...node.querySelectorAll('img')].map((e) => ({ src: e.getAttribute('src'), alt: e.getAttribute('alt'), attrs: e.getAttributeNames().sort() })),
        links: [...node.querySelectorAll('a')].map((e) => ({ href: e.getAttribute('href'), attrs: e.getAttributeNames().sort() })),
        codes: [...node.querySelectorAll('code')].map((e) => e.textContent),
        ems: node.querySelectorAll('em').length,
        text: node.textContent,
      });
    }
    await Promise.all([...document.images].filter((img) => !img.complete).map((img) => new Promise((resolve) => { img.addEventListener('load', resolve); img.addEventListener('error', resolve); })));   // blocked loads have failed, so any injected onerror has fired
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { out, flags: Object.keys(window).filter((k) => k.startsWith('__xss')),
      handlers: [...document.querySelectorAll('*')].filter((e) => [...e.attributes].some((a) => a.name.toLowerCase().startsWith('on'))).map((e) => e.outerHTML.slice(0, 200)),
      dangerous: document.querySelectorAll('script, iframe, object, embed').length };
  }, XSS_CASES);

  assert.deepEqual(result.flags, [], 'no injected script ran');
  assert.deepEqual(result.handlers, [], 'no element in the document has an on* attribute');
  assert.equal(result.dangerous, 0, 'no script, iframe, object or embed element');
  for (const [i, c] of XSS_CASES.entries()) {
    const got = result.out[i];
    assert.deepEqual(got.handlers, [], `${c.name}: no on* attribute`);
    assert.deepEqual(got.imgs.map(({ src, alt }) => ({ src, alt })), c.imgs, `${c.name}: images`);
    assert.deepEqual(got.links.map((l) => l.href), c.links, `${c.name}: links`);
    for (const img of got.imgs) assert.deepEqual(img.attrs, ['alt', 'class', 'loading', 'src'], `${c.name}: img attributes`);
    for (const link of got.links) assert.deepEqual(link.attrs, ['href', 'rel', 'target'], `${c.name}: link attributes`);
    if (c.codes) { assert.deepEqual(got.codes, c.codes, `${c.name}: code spans`); assert.equal(got.ems, 0, `${c.name}: no emphasis`); }
    if (c.text !== undefined) assert.ok(got.text.includes(c.text), `${c.name}: shown as text`);
  }
  assert.deepEqual(page.errors, [], 'no browser runtime errors');
  console.log(`PASS: ${XSS_CASES.length} hostile markdown inputs render inert in ${browserType.name()}; benign images and links still render`);
} finally { await browser.close(); }
