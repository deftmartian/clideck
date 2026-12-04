// CliDeck code view: syntax colours (Lezer tag -> CSS variable) and editor chrome.
// Every colour is a var(--code-*) / app token, so a data-theme switch repaints through CSS alone.
// Variables live in public/css/fork-code-view.css (dark on :root, light on :root[data-theme="light"]).
import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const c = (name) => `var(--code-${name})`;

// ORDER MATTERS. A span can carry several classes (Markdown `Heading/...`, `Link/...`, Rust `Attribute/...`
// inherit into their children); the rule defined LATER wins the cascade. So: block-level content first,
// code roles next, then punctuation/meta/comment, then diff and invalid last.
export const codeHighlight = HighlightStyle.define([
  // ── prose structure (Markdown and friends) ──
  { tag: t.heading, color: c("heading"), fontWeight: "700" },
  { tag: t.quote, color: c("string") },                    // also shell $(…) and `…`, which the legacy mode tags "quote"
  { tag: t.link, color: c("link") },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.strikethrough, textDecoration: "line-through" },

  // ── keywords: one hue for control / definition / module / modifier / operator keywords, and this/self ──
  { tag: t.keyword, color: c("keyword") },

  // ── types, classes, namespaces; the defining occurrence is semibold ──
  { tag: [t.typeName, t.className, t.namespace], color: c("type") },
  { tag: [t.definition(t.typeName), t.definition(t.className)], color: c("type"), fontWeight: "600" },

  // ── markup tags (tagName is a subtag of typeName, so this must follow the type rule) ──
  { tag: [t.tagName, t.standard(t.tagName)], color: c("tag") },

  // ── functions: calls, macros, shell/SQL builtins; the defining occurrence is semibold ──
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.standard(t.variableName), t.standard(t.name)], color: c("function") },
  { tag: [t.function(t.definition(t.variableName)), t.function(t.definition(t.propertyName))], color: c("function"), fontWeight: "600" },

  // ── declared names: properties, keys, attributes, binding sites, shell $vars; Markdown code ──
  { tag: [t.propertyName, t.definition(t.variableName), t.monospace], color: c("property") },

  // ── literals ──
  { tag: t.string, color: c("string") },                   // covers special(string), docString, character, attributeValue
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color, t.escape, t.regexp, t.labelName,
          t.constant(t.name), t.constant(t.className), t.special(t.variableName), t.special(t.name), t.special(t.brace)],
    color: c("constant") },
  { tag: t.url, color: c("link"), textDecoration: "underline", textUnderlineOffset: "2px" },

  // ── structure: operators a step under text, punctuation and meta a step under that ──
  { tag: t.operator, color: c("operator") },
  { tag: [t.punctuation, t.derefOperator], color: c("punct") },
  { tag: [t.meta, t.contentSeparator], color: c("meta") }, // meta covers annotation, documentMeta, processingInstruction
  { tag: t.comment, color: c("comment"), fontStyle: "italic" },

  // ── diff and errors ──
  { tag: t.inserted, color: c("inserted") },
  { tag: t.deleted, color: c("deleted") },
  { tag: t.changed, color: c("changed") },
  { tag: t.invalid, color: c("invalid"), textDecoration: "underline wavy", textDecorationThickness: "1px", textUnderlineOffset: "3px" },
]);
// Deliberately unstyled (render in --code-fg): variableName, local(variableName), name, content, list.

export const codeTheme = EditorView.theme({
  "&": { height: "100%", color: c("fg"), backgroundColor: c("bg"), fontSize: "12.5px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65", overflow: "auto", fontVariantLigatures: "none" },
  ".cm-content": { caretColor: c("cursor"), padding: "10px 0 56px" },   // 56px: clears the fixed bottom-right "Auto layout" control (fork-mobile.css),
  ".cm-line": { padding: "0 16px 0 10px" },

  // cursor
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: c("cursor"), borderLeftWidth: "2px" },

  // gutter: same surface as the code, no rule; the number of the active line steps up, nothing else
  ".cm-gutters": { backgroundColor: c("bg"), color: c("gutter"), border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 14px", minWidth: "calc(2ch + 22px)", fontVariantNumeric: "tabular-nums" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: c("gutter-active") },
  "&.cm-focused .cm-activeLineGutter": { backgroundColor: c("active-line") },

  // active line: only while the editor has focus (a read-only preview should not stripe line 1); translucent,
  // because the drawn selection sits underneath the line
  ".cm-activeLine": { backgroundColor: "transparent" },
  "&.cm-focused .cm-activeLine": { backgroundColor: c("active-line") },

  // selection (drawSelection): neutral, so every token keeps its hue contrast
  ".cm-selectionBackground": { backgroundColor: c("selection-blur") },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": { backgroundColor: c("selection") },
  "& ::selection": { backgroundColor: c("selection") },   // only seen if drawSelection() is ever removed
  ".cm-selectionMatch": { backgroundColor: c("selection-blur"), outline: "1px solid var(--border-strong)", borderRadius: "2px" },

  // brackets
  "&.cm-focused .cm-matchingBracket": { backgroundColor: c("bracket-bg"), outline: `1px solid ${c("bracket-border")}`, borderRadius: "2px" },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "color-mix(in srgb, var(--danger) 22%, transparent)", outline: "1px solid var(--danger)", borderRadius: "2px" },

  // search: every hit is an amber outline with a light wash (the terminal's search language);
  // the current hit is solid amber with the text knocked out
  ".cm-searchMatch": { backgroundColor: c("match-bg"), outline: `1px solid ${c("match-border")}`, borderRadius: "2px" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: c("match-current-bg"), outline: `1px solid ${c("match-current-bg")}` },
  ".cm-searchMatch.cm-searchMatch-selected, .cm-searchMatch.cm-searchMatch-selected *": { color: c("match-current-fg") },

  // folding (when foldGutter() is added)
  ".cm-foldGutter .cm-gutterElement": { boxSizing: "border-box", width: "14px", padding: "0 2px", textAlign: "center", color: c("gutter"), cursor: "pointer" },
  ".cm-foldGutter .cm-gutterElement:hover": { color: c("fg") },
  ".cm-foldPlaceholder": { margin: "0 4px", padding: "0 6px", border: "1px solid var(--border-strong)", borderRadius: "4px", backgroundColor: "var(--surface-3)", color: "var(--dim)" },

  // search / replace panel: continues the .cv-meta strip, controls borrowed from .term-search
  ".cm-panels": { backgroundColor: "var(--bg-side)", color: "var(--text)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  // each row is a flex line (the <br> between rows breaks it), so labels, check boxes, buttons, fields and the counter share one centre line
  ".cm-panel.cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", rowGap: "6px", padding: "8px 34px 8px 12px", fontFamily: "var(--sans)", fontSize: "12px", lineHeight: "1.4" },
  ".cm-panel.cm-search br": { flexBasis: "100%", height: "0" },
  ".cm-panel.cm-search .cm-button, .cm-panel.cm-search .cm-textfield": { margin: "0 6px 0 0", verticalAlign: "middle" },
  ".cm-panel.cm-search .cm-button": { whiteSpace: "nowrap", flex: "none" },
  // the fields shrink before any button wraps, so Replace / Replace all stay on the replace row
  ".cm-panel.cm-search .cm-textfield": { flex: "1 1 110px", minWidth: "0", maxWidth: "240px" },
  ".cm-panel.cm-search label": { display: "inline-flex", alignItems: "center", gap: "4px", margin: "0 8px 0 2px", color: "var(--dim)", fontSize: "11.5px" },
  ".cm-panel.cm-search input[type=checkbox]": { appearance: "none", WebkitAppearance: "none", width: "13px", height: "13px", margin: "0", flex: "none",
    border: "1px solid var(--border-strong, var(--border))", borderRadius: "3px", backgroundColor: "var(--surface-2)", cursor: "pointer", display: "inline-block", position: "relative" },
  ".cm-panel.cm-search input[type=checkbox]:checked": { backgroundColor: "var(--accent)", borderColor: "var(--accent)" },
  ".cm-panel.cm-search input[type=checkbox]:checked::after": { content: '""', position: "absolute", left: "3.5px", top: "0.5px", width: "3px", height: "7px",
    border: "solid var(--bg, #fff)", borderWidth: "0 1.5px 1.5px 0", transform: "rotate(45deg)" },
  ".cm-panel.cm-search input[type=checkbox]:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "1px" },
  ".cm-searchCount": { margin: "0 8px", color: "var(--dim)", fontSize: "11.5px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" },
  ".cm-textfield": { minWidth: "180px", margin: "0 6px 0 0", padding: "5px 8px", border: "1px solid var(--border)", borderRadius: "7px",
    backgroundColor: "var(--surface-2)", color: "var(--text)", fontFamily: "var(--sans)", fontSize: "12px", outline: "none" },
  ".cm-textfield:focus": { borderColor: "var(--accent)" },
  ".cm-textfield::placeholder": { color: "var(--faint)" },
  ".cm-button": { margin: "0 4px 0 0", padding: "4px 9px", border: "1px solid var(--border)", borderRadius: "6px", backgroundImage: "none",
    backgroundColor: "transparent", color: "var(--dim)", fontFamily: "var(--sans)", fontSize: "12px", cursor: "pointer" },
  ".cm-button:hover": { backgroundColor: "var(--surface-2)", color: "var(--text)" },
  ".cm-button:active": { backgroundImage: "none", backgroundColor: "var(--surface-3)" },
  ".cm-button:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "-2px" },
  ".cm-panel.cm-search [name=close]": { top: "10px", right: "8px", width: "22px", height: "22px", padding: "0", borderRadius: "5px",
    backgroundColor: "transparent", color: "var(--dim)", fontSize: "16px", lineHeight: "1", cursor: "pointer" },
  ".cm-panel.cm-search [name=close]:hover": { backgroundColor: "var(--surface-3)", color: "var(--text)" },

  // tooltips, special characters, the host's read-along cue
  ".cm-tooltip": { border: "1px solid var(--border-strong)", borderRadius: "8px", backgroundColor: "var(--surface-2)", color: "var(--text)", boxShadow: "0 4px 14px var(--shadow)" },
  ".cm-yamlConstant, .cm-yamlConstant *": { color: c("constant") },   // YAML true / null / numbers (tools/code-yaml.js)
  ".cm-specialChar": { color: c("invalid") },
  ".cm-readAlong": { backgroundColor: "color-mix(in srgb, #f0be4d 26%, transparent)" },
});
