// Entry of the lazily loaded code-view bundle (built by tools/build-client.js into dist/public/vendor/code/,
// code-split: each language pack is its own chunk, fetched only when a file of that language is shown).
// public/js/fork-code-view.js imports it by URL at runtime; nothing under public/js imports these packages,
// so the fake-DOM tests (plain Node) never need them.
import { EditorState, Compartment, StateEffect, StateField, Text } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars } from "@codemirror/view";
import { syntaxHighlighting, bracketMatching, indentOnInput, foldGutter, foldKeymap } from "@codemirror/language";
import { resolveLanguage, usesYaml } from "./code-languages.js";
import { search, searchKeymap, openSearchPanel, highlightSelectionMatches } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { searchPhrases, searchCounter } from "./code-search-ui.js";
import { yamlConstants } from "./code-yaml.js";
import { codeHighlight, codeTheme } from "./code-highlight.js";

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
// `hints` is { path, text }: the full path and the content, for names alone cannot place (group_vars/all, a leading `---`).
export function matchLanguage(name, hints) {
  const description = resolveLanguage(name, hints);
  return description ? description.name : null;
}

// Resolves with a controller; rejects if its language chunk cannot load (the caller falls back). A name with no
// matching language rejects too, unless `plain` is set: then the view is an unhighlighted text editor (files the
// user opened from Files to edit, such as notes, logs and extensionless files).
//   onChange(dirty)  fires when the buffer starts or stops differing from the last saved text
//   onSave()         Ctrl/Cmd+S (always swallowed, so the browser never offers to save the page)
// Read-only until setEditable(true); then history (undo/redo), Tab indents, and Ctrl+H opens find-and-replace.
export async function openView({ parent, doc, name, path, onChange, onSave, wrap = false, plain = false }) {
  const description = resolveLanguage(name, { path, text: doc });
  if (!description && !plain) throw new Error("no language for " + name);
  const support = description ? await description.load() : null;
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
      lineNumbers(), foldGutter({ openText: "\u2304", closedText: "\u203a" }), highlightActiveLine(), highlightActiveLineGutter(), highlightSpecialChars(), drawSelection(),
      history(), indentOnInput(), bracketMatching(), highlightSelectionMatches(),
      syntaxHighlighting(codeHighlight), codeTheme, ...(support ? [support] : []), markField,
      ...(usesYaml(description) ? [yamlConstants] : []),
      search({ top: true }), searchPhrases, searchCounter,
      keymap.of([
        { key: "Mod-s", run: () => { if (onSave) onSave(); return true; }, preventDefault: true },
        { key: "Mod-h", run: openSearchPanel, preventDefault: true },
        ...searchKeymap, ...historyKeymap, ...foldKeymap, ...defaultKeymap,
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
  // The baseline is what is on disk: the current buffer, or `text` when the host knows the disk differs from it
  // ("Keep mine" after an outside change). Dirty is always buffer-versus-baseline, so undoing back to an old
  // state never reads clean while the disk holds something else.
  const settle = (text) => {
    saved = text == null ? view.state.doc : Text.of(text.split("\n"));
    const now = !saved.eq(view.state.doc);
    if (now !== dirty) { dirty = now; if (onChange) onChange(dirty); }
  };
  return {
    language: description ? description.name : "Plain text",
    text: () => view.state.doc.toString(),
    lines: () => view.state.doc.lines,
    isDirty: () => dirty,
    // The buffer is now what is on disk; markSaved(text) says the disk holds `text` instead.
    markSaved: settle,
    // Replace the whole document (a reload from disk): history and dirty state start over, but the cursor and the
    // scroll position stay where they were (clamped to the new text), so a reload on focus does not jump to the top.
    setText: (text) => {
      const { anchor, head } = view.state.selection.main, scroll = view.scrollSnapshot();
      view.setState(make(text));
      const clamp = (at) => Math.min(at, view.state.doc.length);
      view.dispatch({ selection: { anchor: clamp(anchor), head: clamp(head) }, effects: scroll });
      settle();
    },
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
