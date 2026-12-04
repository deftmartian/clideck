// Entry of the lazily loaded code-view bundle (built by tools/build-client.js into dist/public/vendor/code/,
// code-split: each language pack is its own chunk, fetched only when a file of that language is shown).
// public/js/fork-code-view.js imports it by URL at runtime; nothing under public/js imports these packages,
// so the fake-DOM tests (plain Node) never need them.
import { EditorState, Compartment, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars } from "@codemirror/view";
import { LanguageDescription, syntaxHighlighting, bracketMatching, indentOnInput } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap, openSearchPanel, highlightSelectionMatches } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { highlight } from "./code-highlight.js";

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
  ".cm-panel.cm-search label": { color: "var(--dim)" },
  ".cm-panel.cm-search input[type=checkbox]": { accentColor: "var(--accent)" },
  ".cm-button:hover": { backgroundColor: "var(--fill-subtle)" },
  ".cm-textfield:focus": { outline: "2px solid var(--accent)", outlineOffset: "0" },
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
//   onChange(dirty)  fires when the buffer starts or stops differing from the last saved text
//   onSave()         Ctrl/Cmd+S (always swallowed, so the browser never offers to save the page)
// Read-only until setEditable(true); then history (undo/redo), Tab indents, and Ctrl+H opens find-and-replace.
export async function openView({ parent, doc, name, onChange, onSave, wrap = false }) {
  const description = LanguageDescription.matchFilename(languages, String(name || ""));
  if (!description) throw new Error("no language for " + name);
  const support = await description.load();
  const editable = new Compartment();
  const wrapping = new Compartment();
  let wrapOn = !!wrap;
  const modes = {
    view: [EditorState.readOnly.of(true)],
    edit: [EditorState.readOnly.of(false), keymap.of([indentWithTab])],
  };
  let mode = "view", saved = null, dirty = false;
  const make = (text) => EditorState.create({
    doc: text,
    extensions: [
      lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), highlightSpecialChars(), drawSelection(),
      history(), indentOnInput(), bracketMatching(), highlightSelectionMatches(),
      syntaxHighlighting(highlight), theme, support, markField,
      search({ top: true }),
      keymap.of([
        { key: "Mod-s", run: () => { if (onSave) onSave(); return true; }, preventDefault: true },
        { key: "Mod-h", run: openSearchPanel, preventDefault: true },
        ...searchKeymap, ...historyKeymap, ...defaultKeymap,
      ]),
      editable.of(modes[mode]),
      wrapping.of(wrapOn ? EditorView.lineWrapping : []),
      EditorView.contentAttributes.of({ "aria-label": String(name || "Code") }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        const now = !saved.eq(update.state.doc);
        if (now !== dirty) { dirty = now; if (onChange) onChange(dirty); }
      }),
    ],
  });
  const state = make(doc);
  saved = state.doc;
  const view = new EditorView({ state, parent });
  const settle = () => { saved = view.state.doc; if (dirty) { dirty = false; if (onChange) onChange(false); } };
  return {
    language: description.name,
    view,
    text: () => view.state.doc.toString(),
    lines: () => view.state.doc.lines,
    isDirty: () => dirty,
    // The buffer is now what is on disk.
    markSaved: settle,
    // Replace the whole document (a reload from disk): history and dirty state start over.
    setText: (text) => { view.setState(make(text)); settle(); },
    setWrap: (on) => { wrapOn = !!on; view.dispatch({ effects: wrapping.reconfigure(wrapOn ? EditorView.lineWrapping : []) }); },
    setEditable: (on) => { mode = on ? "edit" : "view"; view.dispatch({ effects: editable.reconfigure(modes[mode]) }); },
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
