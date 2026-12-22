// Entry of the lazily loaded Changes-view bundle (built by tools/build-client.js into dist/public/vendor/code/merge.js,
// code-split together with core.js: the per-language chunks, the highlight style and the editor theme are shared
// chunks, so a language is fetched once whichever view needs it). public/js/fork-changes-view.js imports it by URL;
// nothing under public/js imports these packages, so the fake-DOM tests run without the bundle.
//
// Read-only on purpose: every editor is `EditorState.readOnly`, the merge controls (accept / reject / revert) are
// off, and the module offers no way to edit a document.
import { EditorState, Compartment, ChangeSet, RangeSetBuilder } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, lineNumbers, drawSelection, highlightSpecialChars } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { MergeView, unifiedMergeView, getChunks, getOriginalDoc, originalDocChangeEffect } from "@codemirror/merge";
import { highlightTree } from "@lezer/highlight";
import { StyleModule } from "style-mod";
import { resolveLanguage, usesYaml } from "./code-languages.js";
import { yamlConstants } from "./code-yaml.js";
import { codeHighlight, codeTheme } from "./code-highlight.js";

// Cheap and synchronous: filename metadata only, no language pack is fetched.
export function matchLanguage(name, hints) {
  const description = resolveLanguage(name, hints);
  return description ? description.name : null;
}

// `text` is only for whole files (a first-line sniff); a diff hunk has no first line, so snippets pass none.
const loadSupport = async (name, text) => {
  const description = resolveLanguage(name, { path: name, text });
  if (!description) return null;
  try { return { description, support: await description.load() }; } catch { return null; }
};

const PHRASES = EditorState.phrases.of({ "$ unchanged lines": "$ unchanged lines · click to expand", "$ more lines": "$ more lines" });
const DIFF_CONFIG = { scanLimit: 500, timeout: 800 };       // big, very different files fall back to a coarser diff instead of stalling
const COLLAPSE = { margin: 3, minSize: 6 };

// The smallest single replacement that turns `a` into `b`: keeps CodeMirror's scroll and selection state across a refresh.
export function minimalChange(a, b) {
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) { endA--; endB--; }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}

// Lines that are only added (a chunk with no old side) or only removed (no new side) get `chg-pure`: every character of
// them changed, so the changed-word underline says nothing there and CSS drops it (words are marked inside modified lines).
const pureLine = Decoration.line({ class: "chg-pure" });
const pureLines = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) { this.decorations = this.build(update.view); }
  build(view) {
    const info = getChunks(view.state);
    const builder = new RangeSetBuilder();
    if (!info) return builder.finish();
    const doc = view.state.doc, removedSide = info.side === "a";
    const marks = [];
    const markRange = (from, to) => {
      if (to <= from || from > doc.length) return;
      for (let line = doc.lineAt(from); ; line = doc.line(line.number + 1)) {
        if (line.from >= from && line.to <= to) marks.push(line.from);   // the whole line is inside the range
        if (line.to >= Math.min(to - 1, doc.length) || line.number >= doc.lines) break;
      }
    };
    for (const chunk of info.chunks) {
      if (removedSide ? chunk.fromB === chunk.toB : chunk.fromA === chunk.toA) { markRange(removedSide ? chunk.fromA : chunk.fromB, removedSide ? chunk.toA : chunk.toB); continue; }
      // a chunk that also has old text: an inserted (or removed) run inside it can still be whole lines
      for (const change of chunk.changes || []) {
        if (removedSide ? change.fromB === change.toB : change.fromA === change.toA) {
          markRange((removedSide ? chunk.fromA : chunk.fromB) + (removedSide ? change.fromA : change.fromB), (removedSide ? chunk.fromA : chunk.fromB) + (removedSide ? change.toA : change.toB));
        }
      }
    }
    for (const at of [...new Set(marks)].sort((x, y) => x - y)) builder.add(at, at, pureLine);
    return builder.finish();
  }
}, { decorations: (plugin) => plugin.decorations });

// A file that ends with a newline has an empty last line in the editor: it is not a line of the file, so it gets no number.
const lastEmptyLine = (n, state) => (n > 1 && n === state.doc.lines && state.doc.line(n).length === 0 ? "" : String(n));
const EMPTY_SIDE = EditorView.editorAttributes.of({ class: "chg-empty-doc" });

// Opens a diff of two texts into `parent` and resolves with a controller. A name with no language pack (or a pack that
// fails to load) still gets the diff, just uncoloured.
//   mode      "unified" | "split"
//   onHeight  called when the content height may have changed (a collapsed region was expanded)
export async function openDiff({ parent, name, oldText, newText, mode = "unified", wrap = false, onHeight }) {
  const loaded = await loadSupport(name, newText || oldText);
  const wrapping = new Compartment();
  let wrapOn = !!wrap, current = { old: oldText, new: newText }, view = null, unified = null, split = null, kind = null;
  const common = () => [
    lineNumbers({ formatNumber: lastEmptyLine }), highlightSpecialChars(), drawSelection(), EditorState.readOnly.of(true), EditorView.editable.of(false),
    syntaxHighlighting(codeHighlight), codeTheme, PHRASES,
    ...(loaded ? [loaded.support, ...(usesYaml(loaded.description) ? [yamlConstants] : [])] : []),
    wrapping.of(wrapOn ? EditorView.lineWrapping : []),
    EditorView.contentAttributes.of({ "aria-label": String(name || "Changes"), "aria-readonly": "true" }),
    pureLines,
    EditorView.updateListener.of((update) => {
      if (split && !realigning && (update.heightChanged || update.viewportChanged || update.geometryChanged)) realign();
      if (onHeight && update.heightChanged) onHeight();
    }),
  ];
  // The merge view aligns the two panes with spacers and re-measures when an editor's height changes, but it drops a
  // height change that arrives while an earlier measure is still queued, so the spacers can be left sized from
  // heights that have since settled (the panes then sit up to ~40 px apart). Measure once more after every settle.
  let realigning = false, realignQueued = false;
  const realign = () => {
    if (realigning || realignQueued || !split || typeof requestAnimationFrame !== "function") return;
    realignQueued = true;
    const target = split;
    requestAnimationFrame(() => {
      realignQueued = false;
      if (split !== target) return;
      realigning = true;
      try { if (typeof target.measure === "function") target.measure(); } finally { realigning = false; }
    });
  };
  const mount = (next) => {
    destroyViews();
    kind = next;
    if (next === "split") {
      split = new MergeView({
        a: { doc: current.old, extensions: [common(), current.old === "" ? EMPTY_SIDE : []] }, b: { doc: current.new, extensions: [common(), current.new === "" ? EMPTY_SIDE : []] }, parent,
        gutter: true, highlightChanges: true, collapseUnchanged: COLLAPSE, diffConfig: DIFF_CONFIG,
      });
      view = split.b;
      realign();
    } else {
      unified = new EditorView({
        parent, doc: current.new,
        extensions: [common(), unifiedMergeView({ original: current.old, gutter: true, highlightChanges: true, mergeControls: false,
          syntaxHighlightDeletions: true, allowInlineDiffs: false, collapseUnchanged: COLLAPSE, diffConfig: DIFF_CONFIG })],
      });
      view = unified;
    }
  };
  const destroyViews = () => {
    if (split) { split.destroy(); split = null; }
    if (unified) { unified.destroy(); unified = null; }
    view = null;
  };
  mount(mode === "split" ? "split" : "unified");

  const chunks = () => {
    if (split) return split.chunks.map((chunk) => ({ pos: chunk.fromB, view: split.b, deleted: chunk.toA - chunk.fromA, lineHeight: split.a.defaultLineHeight, empty: chunk.toB === chunk.fromB }));
    const state = unified.state, info = getChunks(state);
    if (!info) return [];
    const original = getOriginalDoc(state);
    return info.chunks.map((chunk) => ({
      pos: chunk.fromB, view: unified, empty: chunk.toB === chunk.fromB,
      // a deletion shows as a block above its line: count its lines so a jump lands on the block, not under it
      deleted: chunk.toA > chunk.fromA ? original.lineAt(Math.max(chunk.fromA, chunk.toA - 1)).number - original.lineAt(chunk.fromA).number + 1 : 0,
      lineHeight: unified.defaultLineHeight,
    }));
  };

  return {
    language: loaded ? loaded.description.name : null,
    get mode() { return kind; },
    get view() { return view; },
    // Pixel tops (window coordinates) of every changed chunk, from CodeMirror's height map, so chunks that are
    // not rendered yet are included.
    hunkTops() {
      return chunks().map((chunk) => {
        const at = Math.max(0, Math.min(chunk.pos, chunk.view.state.doc.length));
        return chunk.view.documentTop + chunk.view.lineBlockAt(at).top - chunk.deleted * chunk.lineHeight;
      });
    },
    hunkCount: () => chunks().length,
    setMode(next) { if ((next === "split" ? "split" : "unified") !== kind) mount(next === "split" ? "split" : "unified"); },
    setWrap(on) {
      wrapOn = !!on;
      const effects = wrapping.reconfigure(wrapOn ? EditorView.lineWrapping : []);
      if (split) { split.a.dispatch({ effects }); split.b.dispatch({ effects }); } else if (unified) unified.dispatch({ effects });
    },
    // A refresh: both texts change in place (no rebuild, so scroll position and expanded regions survive).
    update(nextOld, nextNew) {
      const before = current;
      current = { old: nextOld, new: nextNew };
      const oldChange = minimalChange(before.old, nextOld), newChange = minimalChange(before.new, nextNew);
      const changed = (change) => change.to > change.from || change.insert.length > 0;
      if (split) {
        if (changed(oldChange)) split.a.dispatch({ changes: oldChange });
        if (changed(newChange)) split.b.dispatch({ changes: newChange });
      } else if (unified) {
        const effects = changed(oldChange) ? [originalDocChangeEffect(unified.state, ChangeSet.of(oldChange, getOriginalDoc(unified.state).length))] : [];
        if (changed(newChange) || effects.length) unified.dispatch({ ...(changed(newChange) ? { changes: newChange } : {}), effects });
      }
    },
    destroy: destroyViews,
  };
}

let mounted = false;
// Tokens for a few code fragments (the patch renderer's hunks), as [text, class] pairs per line, using the same
// highlight style as the editors. Returns null when no language matches. Snippets are independent documents.
export async function highlightSnippets(name, snippets) {
  const loaded = await loadSupport(name);
  if (!loaded) return null;
  if (!mounted && typeof document !== "undefined" && codeHighlight.module) { StyleModule.mount(document, codeHighlight.module); mounted = true; }
  return snippets.map((text) => {
    const lines = [[]];
    const push = (chunk, cls) => {
      const parts = chunk.split("\n");
      parts.forEach((part, index) => { if (index) lines.push([]); if (part) lines.at(-1).push([part, cls]); });
    };
    let tree;
    try { tree = loaded.support.language.parser.parse(text); } catch { push(text, ""); return lines; }
    let at = 0;
    highlightTree(tree, codeHighlight, (from, to, cls) => {
      if (from > at) push(text.slice(at, from), "");
      push(text.slice(from, to), cls); at = to;
    });
    if (at < text.length) push(text.slice(at), "");
    return lines;
  });
}
