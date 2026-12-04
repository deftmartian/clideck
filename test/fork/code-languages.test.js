// Fork: the code view's language table (tools/code-languages.js) against the real Lezer parsers.
const test = require('node:test');
const assert = require('node:assert/strict');

async function classes(name, source) {
  const { languages } = await import('../../tools/code-languages.js');
  const { LanguageDescription } = await import('@codemirror/language');
  const { tags: t, tagHighlighter, highlightTree } = await import('@lezer/highlight');
  const description = LanguageDescription.matchFilename(languages, name);
  const support = await description.load();
  const highlighter = tagHighlighter([
    { tag: t.function(t.propertyName), class: 'call-prop' },
    { tag: t.function(t.definition(t.variableName)), class: 'def-fn' },
    { tag: t.function(t.definition(t.propertyName)), class: 'def-method' },
    { tag: t.propertyName, class: 'prop' },
    { tag: t.definition(t.propertyName), class: 'def-prop' },
    { tag: t.heading, class: 'heading' },
    { tag: t.strikethrough, class: 'strike' },
    { tag: t.keyword, class: 'keyword' },
    { tag: t.string, class: 'string' },
  ]);
  const found = {};
  highlightTree(support.language.parser.parse(source), highlighter, (from, to, cls) => { found[source.slice(from, to)] = cls; });
  return found;
}

test('Go: qualified calls read as calls and method declarations as definitions', async () => {
  const found = await classes('main.go', 'package main\nfunc (s *S) Close() error { return fmt.Errorf("x") }\n');
  assert.equal(found.Errorf, 'call-prop');
  assert.equal(found.Close, 'def-fn');
});

test('TypeScript and JavaScript: class method names are function definitions', async () => {
  assert.equal((await classes('a.ts', 'class A { run() { return 1 } }\n')).run, 'def-method');
  assert.equal((await classes('a.js', 'class A { run() { return 1 } }\n')).run, 'def-method');
  assert.equal((await classes('a.tsx', 'class A { run() { return 1 } }\n')).run, 'def-method');
});

test('Markdown loads with GFM and highlights fenced code', async () => {
  const found = await classes('notes.md', '# Title\n\n~~gone~~\n\n```js\nconst a = "x";\n```\n');
  assert.equal(found['# Title'] || found.Title, 'heading');
  assert.ok(Object.values(found).includes('strike'), 'GFM strikethrough is parsed');
  assert.equal(found.const, 'keyword');
  assert.equal(found['"x"'], 'string');
});

test('Diff highlights without the legacy mode\'s unknown-tag console warning', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const { languages } = await import('../../tools/code-languages.js');
    const { LanguageDescription } = await import('@codemirror/language');
    const { highlightTree, tagHighlighter, tags: t } = await import('@lezer/highlight');
    const support = await LanguageDescription.matchFilename(languages, 'change.diff').load();
    const source = '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old  \n+new\n';
    const seen = [];
    highlightTree(support.language.parser.parse(source), tagHighlighter([{ tag: t.inserted, class: 'ins' }, { tag: t.deleted, class: 'del' }]), (a, b, c) => seen.push(c));
    assert.ok(seen.includes('ins') && seen.includes('del'));
  } finally { console.warn = original; }
  assert.deepEqual(warnings, []);
});
