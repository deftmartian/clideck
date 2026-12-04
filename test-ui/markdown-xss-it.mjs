// IT — markdown preview XSS. The fake DOM stores innerHTML as a string, so each rendered block's markup is
// tokenised here and checked as a browser would see it: no on* attribute, no script/iframe, and the decoded
// attribute values are exactly what the author wrote. Real parsing is covered by markdown-xss-browser.mjs.
import { installFakeDom } from "./fakedom.mjs";
import { XSS_CASES } from "./fixtures/markdown-xss-cases.mjs";
installFakeDom();

const { renderMarkdown } = await import("../public/js/ui/content-renderers.js");
const { esc } = await import("../public/js/util.js");

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log("  ok   " + n); } else { fail++; console.log("  FAIL " + n); } };
const decode = (s) => s.replace(/&(quot|#39|lt|gt|amp);/g, (_m, e) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" }[e]));
const markup = (el, out = []) => { if (el.innerHTML) out.push(el.innerHTML); for (const c of el._kids || []) markup(c, out); return out; };
const TAG = /<([a-zA-Z][^\s/>]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
// Tokenise markup into elements with decoded attributes; text between tags is returned as `text`.
function parse(html) {
  const elements = [];
  const text = html.replace(TAG, (_m, tag, attrs) => {
    const el = { tag: tag.toLowerCase(), attrs: {} };
    for (const a of attrs.matchAll(ATTR)) el.attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? "");
    elements.push(el);
    return "";
  }).replace(/<\/[^>]*>/g, "");
  return { elements, text: decode(text) };
}

try {
  ok("esc escapes both quote characters", esc(`a"b'c<&>`) === "a&quot;b&#39;c&lt;&amp;&gt;");

  for (const c of XSS_CASES) {
    const parsed = markup(renderMarkdown(c.md)).map(parse);
    const elements = parsed.flatMap((p) => p.elements);
    const text = parsed.map((p) => p.text).join("");
    ok(`${c.name}: no on* attribute`, !elements.some((e) => Object.keys(e.attrs).some((k) => k.startsWith("on"))));
    ok(`${c.name}: no script, iframe or other unexpected element`,
      elements.every((e) => ["p", "figure", "img", "figcaption", "a", "code", "em", "strong", "table", "thead", "tbody", "tr", "th", "td"].includes(e.tag)));
    const imgs = elements.filter((e) => e.tag === "img");
    const links = elements.filter((e) => e.tag === "a");
    ok(`${c.name}: images are ${JSON.stringify(c.imgs)}`,
      JSON.stringify(imgs.map((e) => ({ src: e.attrs.src, alt: e.attrs.alt }))) === JSON.stringify(c.imgs));
    ok(`${c.name}: links are ${JSON.stringify(c.links)}`, JSON.stringify(links.map((e) => e.attrs.href)) === JSON.stringify(c.links));
    ok(`${c.name}: only expected attributes on img and a`,
      imgs.every((e) => Object.keys(e.attrs).every((k) => ["class", "src", "alt", "loading"].includes(k)))
      && links.every((e) => Object.keys(e.attrs).every((k) => ["href", "target", "rel"].includes(k))));
    if (c.text !== undefined) ok(`${c.name}: shown as text ${JSON.stringify(c.text)}`, text.includes(c.text));
    // A caption is text, so it must not carry markup of its own, nor be escaped twice.
    for (const html of markup(renderMarkdown(c.md))) {
      const cap = /<figcaption>([^]*?)<\/figcaption>/.exec(html);
      if (cap) ok(`${c.name}: figcaption is plain, singly escaped text`, !/<|&amp;(quot|#39|lt|gt);/.test(cap[1]));
    }
    if (c.codes) {
      const spans = [...markup(renderMarkdown(c.md)).join("").matchAll(/<code>([^<]*)<\/code>/g)].map((m) => decode(m[1]));
      ok(`${c.name}: code spans are ${JSON.stringify(c.codes)}, not re-parsed as emphasis`, JSON.stringify(spans) === JSON.stringify(c.codes) && !elements.some((e) => e.tag === "em"));
    }
    if (c.benign && c.name.startsWith("benign")) ok(`${c.name}: emphasis and code survive`, /<em>em<\/em>/.test(markup(renderMarkdown(c.md)).join("")) && /<code>code<\/code>/.test(markup(renderMarkdown(c.md)).join("")));
  }

  // A literal placeholder byte in the source must not reach the restore pass.
  ok("a literal \\u0001 in the source does not forge a placeholder", (() => {
    const html = markup(renderMarkdown("`x` \u00010\u0001")).join("");
    return !html.includes("\u0001") && (html.match(/<code>/g) || []).length === 1;
  })());

  console.log(`\n${fail === 0 ? "✓" : "✗"} ${pass} passed, ${fail} failed`);
} catch (e) { console.log("THREW", e && e.stack || e); fail++; }
process.exit(fail === 0 ? 0 : 1);
