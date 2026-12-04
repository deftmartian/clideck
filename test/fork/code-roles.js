// Test helper: parse a source with the code view's real language table and report, per token, the semantic
// role the highlight tags resolve to (a tag -> label highlighter, so tests assert tags, not colours).
async function roles(name, source) {
  const { languages } = await import('../../tools/code-languages.js');
  const { LanguageDescription } = await import('@codemirror/language');
  const { tags: t, tagHighlighter, highlightTree } = await import('@lezer/highlight');
  const highlighter = tagHighlighter([
    { tag: t.function(t.definition(t.variableName)), class: 'def-function' },
    { tag: t.function(t.definition(t.propertyName)), class: 'def-method' },
    { tag: t.function(t.variableName), class: 'function' },
    { tag: t.function(t.propertyName), class: 'call-prop' },
    { tag: t.macroName, class: 'macro' },
    { tag: t.definition(t.typeName), class: 'def-type' },
    { tag: t.typeName, class: 'type' },
    { tag: t.className, class: 'type' },
    { tag: t.namespace, class: 'namespace' },
    { tag: t.definition(t.propertyName), class: 'def-prop' },
    { tag: t.propertyName, class: 'property' },
    { tag: t.definition(t.variableName), class: 'def-var' },
    { tag: t.controlKeyword, class: 'control' },
    { tag: t.keyword, class: 'keyword' },
    { tag: t.string, class: 'string' },
    { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.constant(t.name), t.special(t.variableName)], class: 'constant' },
    { tag: t.tagName, class: 'tag' },
    { tag: t.operator, class: 'operator' },
    { tag: t.punctuation, class: 'punct' },
    { tag: t.meta, class: 'meta' },
    { tag: t.comment, class: 'comment' },
    { tag: t.variableName, class: 'variable' },
    { tag: t.attributeName, class: 'attr' },
    { tag: t.labelName, class: 'label' },
  ]);
  const description = LanguageDescription.matchFilename(languages, name);
  const support = await description.load();
  const found = {};
  const list = [];
  highlightTree(support.language.parser.parse(source), highlighter, (from, to, cls) => { found[source.slice(from, to)] = cls; list.push([source.slice(from, to), cls]); });
  return { found, list };
}
module.exports = { roles };
