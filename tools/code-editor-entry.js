// Entry of the lazily loaded code-view bundle (built by tools/build-client.js into dist/public/vendor/code/,
// code-split: each language pack is its own chunk, fetched only when a file of that language is shown).
// public/js/fork-code-view.js imports it by URL at runtime; nothing under public/js imports these packages,
// so the fake-DOM tests (plain Node) never need them.
import { EditorState, Compartment, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars } from "@codemirror/view";
import { LanguageDescription, HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { tags as t } from "@lezer/highlight";

// Colours come from CSS variables (public/css/fork-code-view.css) so a light/dark switch needs no re-render.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: "var(--syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName], color: "var(--syn-function)" },
  { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: "var(--syn-type)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--syn-attr)" },
  { tag: [t.tagName, t.angleBracket], color: "var(--syn-tag)" },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.derefOperator], color: "var(--syn-punct)" },
  { tag: [t.link, t.url, t.heading], color: "var(--syn-function)" },
  { tag: t.heading, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.invalid, color: "var(--danger)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--surface-1)", fontSize: "12.5px" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65", overflow: "auto" },
  ".cm-content": { caretColor: "var(--accent)", padding: "10px 0 24px" },
  "&.cm-focused": { outline: "none" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--surface-1)", color: "var(--faint)", border: "none", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--accent-soft)", color: "var(--dim)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, ::selection": { backgroundColor: "var(--fill-subtle)" },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--working) 28%, transparent)", outline: "1px solid color-mix(in srgb, var(--working) 55%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--accent) 38%, transparent)" },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "var(--fill-subtle)", outline: "1px solid var(--border-strong)" },
  ".cm-panels": { backgroundColor: "var(--surface-2)", color: "var(--text)", borderColor: "var(--border)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panel.cm-search": { fontFamily: "var(--sans)", fontSize: "12px" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label": { fontFamily: "var(--sans)", fontSize: "12px", color: "var(--text)" },
  ".cm-textfield": { backgroundColor: "var(--surface-1)", border: "1px solid var(--border-strong)", borderRadius: "5px", color: "var(--text)", padding: "2px 6px" },
  ".cm-button": { backgroundImage: "none", backgroundColor: "var(--surface-3)", border: "1px solid var(--border-strong)", borderRadius: "5px", color: "var(--text)" },
  ".cm-button:active": { backgroundImage: "none", backgroundColor: "var(--fill-subtle)" },
  ".cm-panel.cm-search [name=close]": { color: "var(--dim)" },
  ".cm-readAlong": { backgroundColor: "color-mix(in srgb, #f0be4d 26%, transparent)" },
  ".cm-specialChar": { color: "var(--danger)" },
});

// The read-along mark: one decoration range, set and cleared by the host (content-dock codeReadAlong).
const setMark = StateEffect.define();
const markField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(setMark)) {
      value = effect.value ? Decoration.set([Decoration.mark({ class: "cm-readAlong" }).range(effect.value[0], effect.value[1])]) : Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// Cheap and synchronous: filename metadata only, no language pack is fetched.
export function matchLanguage(name) {
  const description = LanguageDescription.matchFilename(languages, String(name || ""));
  return description ? description.name : null;
}

// Resolves with a controller; rejects if no pack matches or its chunk cannot load (the caller falls back).
export async function openView({ parent, doc, name, extensions = [] }) {
  const description = LanguageDescription.matchFilename(languages, String(name || ""));
  if (!description) throw new Error("no language for " + name);
  const support = await description.load();
  const editable = new Compartment();
  const state = EditorState.create({
    doc,
    extensions: [
      lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), highlightSpecialChars(), drawSelection(),
      history(), indentOnInput(), bracketMatching(), highlightSelectionMatches(),
      syntaxHighlighting(highlight), theme, support, markField,
      search({ top: true }),
      keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      editable.of(EditorState.readOnly.of(true)),
      EditorView.contentAttributes.of({ "aria-label": String(name || "Code") }),
      ...extensions,
    ],
  });
  const view = new EditorView({ state, parent });
  return {
    language: description.name,
    view,
    text: () => view.state.doc.toString(),
    lines: () => view.state.doc.lines,
    // mark(from, to) paints the read-along cue and scrolls it into view; mark(null) clears it.
    mark: (from, to) => {
      if (from == null) { view.dispatch({ effects: setMark.of(null) }); return; }
      const length = view.state.doc.length;
      const a = Math.max(0, Math.min(from, length)), b = Math.max(a, Math.min(to, length));
      if (b > a) view.dispatch({ effects: [setMark.of([a, b]), EditorView.scrollIntoView(a, { y: "center" })] });
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
