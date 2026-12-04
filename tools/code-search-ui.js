// Find panel extras: Title-case labels (the stock phrases are lower case) and a "3 of 7" match counter.
import { EditorState } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { getSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";

export const searchPhrases = EditorState.phrases.of({
  next: "Next", previous: "Previous", all: "All", "match case": "Match case", regexp: "Regex", "by word": "Whole word",
  replace: "Replace", "replace all": "Replace all",
});

const CAP = 2000;

// Pure: how many matches, and which one the selection sits on (0 when none), counting at most CAP.
export function countMatches(state) {
  const query = getSearchQuery(state);
  if (!query.valid) return { total: 0, current: 0, capped: false };
  const { from, to } = state.selection.main;
  let total = 0, current = 0;
  for (const cursor = query.getCursor(state); !cursor.next().done;) {
    total++;
    if (cursor.value.from === from && cursor.value.to === to) current = total;
    if (total >= CAP) return { total, current, capped: true };
  }
  return { total, current, capped: false };
}

export function counterText(state) {
  const query = getSearchQuery(state);
  if (!query.search) return "";
  const { total, current, capped } = countMatches(state);
  if (!total) return "No results";
  const n = capped ? total + "+" : String(total);
  return current ? `${current} of ${n}` : `${n} ${total === 1 && !capped ? "match" : "matches"}`;
}

// When the query changes and the selection is not already on a match, select the first match at or after the
// selection, so the counter reads "1 of N" and the current-match colour shows. It only moves the selection (never
// the text or the focus), and it stays put while the selection is on a match, so typing more of a query does not
// jump around.
export function firstMatchSelection(state) {
  const query = getSearchQuery(state);
  if (!query.valid) return null;
  const { from, to } = state.selection.main;
  const at = query.getCursor(state, from);
  let first = null;
  for (let step = at.next(); !step.done; step = at.next()) { first = step.value; break; }
  if (!first) { const wrap = query.getCursor(state, 0).next(); if (!wrap.done) first = wrap.value; }
  if (!first || (first.from === from && first.to === to)) return null;
  return first;
}

export const searchCounter = ViewPlugin.fromClass(class {
  constructor(view) { this.key = ""; this.sync(view); }
  update(update) {
    this.sync(update.view);
    const query = getSearchQuery(update.state);
    const key = [query.search, query.caseSensitive, query.regexp, query.wholeWord].join("\0");
    if (key === this.key) return;
    this.key = key;
    if (!query.search || !update.view.dom.querySelector(".cm-panel.cm-search")) return;
    const { view } = update;
    queueMicrotask(() => {
      if (!view.dom.isConnected) return;
      const match = firstMatchSelection(view.state);
      if (match) view.dispatch({ selection: { anchor: match.from, head: match.to }, effects: EditorView.scrollIntoView(match.from, { y: "nearest" }) });
    });
  }
  sync(view) {
    const panel = view.dom.querySelector(".cm-panel.cm-search");
    if (!panel) return;
    let el = panel.querySelector(".cm-searchCount");
    if (!el) {
      el = document.createElement("span");
      el.className = "cm-searchCount";
      el.setAttribute("aria-live", "polite");
      const labels = panel.querySelectorAll("label");
      const last = labels[labels.length - 1];
      if (last) last.after(el); else panel.append(el);
    }
    const text = counterText(view.state);
    if (el.textContent !== text) el.textContent = text;
  }
});
