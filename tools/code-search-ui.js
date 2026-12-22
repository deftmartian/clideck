import { EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { getSearchQuery } from "@codemirror/search";

export const searchPhrases = EditorState.phrases.of({
  next: "Next", previous: "Previous", all: "All", "match case": "Match case", regexp: "Regex", "by word": "Whole word",
  replace: "Replace", "replace all": "Replace all",
});

const CAP = 2000;

// Pure: where the matches are (at most CAP of them), as ascending from / to offsets. This is the one full-document
// walk; the counter keeps its result and only walks again when the text or the query changes.
export function scanMatches(state) {
  const found = { froms: [], tos: [], capped: false };
  const query = getSearchQuery(state);
  if (!query.valid) return found;
  for (const cursor = query.getCursor(state); !cursor.next().done;) {
    found.froms.push(cursor.value.from); found.tos.push(cursor.value.to);
    if (found.froms.length >= CAP) { found.capped = true; break; }
  }
  return found;
}

// Which match (1-based) the range sits on, 0 when none: a binary search, so moving the selection never rescans.
export function matchIndex(found, from, to) {
  let low = 0, high = found.froms.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (found.froms[mid] < from) low = mid + 1; else if (found.froms[mid] > from) high = mid - 1;
    else return found.tos[mid] === to ? mid + 1 : 0;
  }
  return 0;
}

// How many matches, and which one the selection sits on (0 when none), counting at most CAP.
export function countMatches(state, found = scanMatches(state)) {
  const { from, to } = state.selection.main;
  return { total: found.froms.length, current: matchIndex(found, from, to), capped: found.capped };
}

export function counterText(state, found) {
  const query = getSearchQuery(state);
  if (!query.search) return "";
  const { total, current, capped } = countMatches(state, found);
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
  const step = at.next();
  let first = step.done ? null : step.value;
  if (!first) { const wrap = query.getCursor(state, 0).next(); if (!wrap.done) first = wrap.value; }
  if (!first || (first.from === from && first.to === to)) return null;
  return first;
}

const queryKey = (query) => [query.search, query.caseSensitive, query.regexp, query.wholeWord].join("\0");

export class SearchCounter {
  constructor(view) { this.key = queryKey(getSearchQuery(view.state)); this.panel = null; this.found = null; this.sync(view, true); }
  update(update) {
    const query = getSearchQuery(update.state);
    const key = queryKey(query);
    // The scan runs when the text or the query changed, or the panel just appeared (sync); a scroll or a cursor move
    // only re-derives "3 of 7" from the kept offsets.
    this.sync(update.view, update.docChanged || key !== this.key);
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
  sync(view, rescan) {
    const panel = view.dom.querySelector(".cm-panel.cm-search");
    if (!panel) { this.panel = null; return; }
    let el = panel.querySelector(".cm-searchCount");
    if (!el) {
      el = document.createElement("span");
      el.className = "cm-searchCount";
      el.setAttribute("aria-live", "polite");
      const labels = panel.querySelectorAll("label");
      const last = labels[labels.length - 1];
      if (last) last.after(el); else panel.append(el);
    }
    if (rescan || panel !== this.panel || !this.found) this.found = scanMatches(view.state);
    this.panel = panel;
    const text = counterText(view.state, this.found);
    if (el.textContent !== text) el.textContent = text;
  }
}
export const searchCounter = ViewPlugin.fromClass(SearchCounter);
