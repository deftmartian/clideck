// Hostile markdown inputs shared by the fake-DOM suite (markdown-xss-it.mjs) and the real-browser lane
// (markdown-xss-browser.mjs). Each case lists the images and links a correct render may contain; every
// value is the decoded attribute value, so an escaping mistake shows up as a changed value or a new element.
// `codes` lists the code spans' text. The last cases are benign input that must keep working.
export const XSS_CASES = [
  { name: 'alt with a quote', md: '![x" onerror="window.__xss1=1](https://nonexistent.invalid/a.png)',
    imgs: [{ src: 'https://nonexistent.invalid/a.png', alt: 'x" onerror="window.__xss1=1' }], links: [] },
  { name: 'backticks and a URL in an alt', md: '![`a` https://x/onerror=window.__xss2=1//](https://nonexistent.invalid/b.png)',
    imgs: [{ src: 'https://nonexistent.invalid/b.png', alt: 'a https://x/onerror=window.__xss2=1//' }], links: [] },
  { name: 'single quote in an href', md: "[t](https://a/'onmouseover='window.__xss3=1)",
    imgs: [], links: ["https://a/'onmouseover='window.__xss3=1"] },
  { name: 'table cell', md: '| a |\n|---|\n| ![q" onerror="window.__xss4=1](/nope.png) |',
    imgs: [{ src: '/nope.png', alt: 'q" onerror="window.__xss4=1' }], links: [] },
  { name: 'raw HTML', md: '<img src=x onerror="window.__xss5=1">', imgs: [], links: [], text: '<img src=x onerror="window.__xss5=1">' },
  { name: 'javascript: link', md: '[c](javascript:window.__xss6=1)', imgs: [], links: [], text: 'c' },
  { name: 'emphasis in an href', md: '[t](https://a/*b" onmouseover="window.__xss7=1*)', imgs: [], links: ['https://a/'] },
  { name: 'backticks in an href', md: '[t](https://a/`x" onfocus="window.__xss8=1`)',
    imgs: [], links: ['https://a/x" onfocus="window.__xss8=1'] },
  { name: 'strong and a URL in an alt', md: '![**a** https://x/" onerror="window.__xss9=1//](https://nonexistent.invalid/c.png)',
    imgs: [{ src: 'https://nonexistent.invalid/c.png', alt: '**a** https://x/" onerror="window.__xss9=1//' }], links: [] },
  { name: 'image nested in a link', md: '[![`a` https://q/onerror=window.__xss10=1//](https://nonexistent.invalid/d.png)](https://ok.example/)',
    imgs: [{ src: 'https://nonexistent.invalid/d.png', alt: 'a https://q/onerror=window.__xss10=1//' }], links: ['https://ok.example/'] },
  { name: 'benign image, links, emphasis and code', md: '![ok alt](https://e.example/p.png) and [site](https://e.example/) *em* `code` https://e.example/x',
    imgs: [{ src: 'https://e.example/p.png', alt: 'ok alt' }], links: ['https://e.example/', 'https://e.example/x'], benign: true },
  { name: 'code spans holding emphasis markers', md: '`*.js` and `*.ts`', imgs: [], links: [], codes: ['*.js', '*.ts'], benign: true },
];
