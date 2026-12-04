// Find panel extras: Title-case labels (the stock phrases are lower case) and a "3 of 7" match counter.
import { EditorState } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { getSearchQuery } from "@codemirror/search";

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

export const searchCounter = ViewPlugin.fromClass(class {
  constructor(view) { this.sync(view); }
  update(update) { this.sync(update.view); }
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
