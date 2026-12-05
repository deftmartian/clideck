// Fork: the find panel's match counter (tools/code-search-ui.js): "3 of 7" is derived from one scan of the document,
// and the scan runs again only when the text or the query changes or the panel opens. A scroll or a cursor move
// must not walk the whole file. A fake view stands in for the editor; the CodeMirror state and search parser are real.
const test = require("node:test");
const assert = require("node:assert/strict");

test("find counter: one scan per text or query change, 'n of N' from the selection", async () => {
const { EditorState } = await import("@codemirror/state");
const { search, SearchQuery, setSearchQuery } = await import("@codemirror/search");
const { SearchCounter, scanMatches, matchIndex, countMatches, counterText } = await import("../../tools/code-search-ui.js");
const ok = (name, pass) => assert.ok(pass, name);

// Count full-document walks: every scan asks the query for a cursor.
let walks = 0;
const realGetCursor = SearchQuery.prototype.getCursor;
SearchQuery.prototype.getCursor = function (...args) { walks++; return realGetCursor.apply(this, args); };

const withQuery = (state, text) => state.update({ effects: setSearchQuery.of(new SearchQuery({ search: text })) }).state;
let state = withQuery(EditorState.create({ doc: "foo bar foo baz foo", extensions: [search()] }), "foo");

// Pure helpers.
const found = scanMatches(state);
ok("scanMatches lists every match offset", JSON.stringify(found.froms) === "[0,8,16]" && JSON.stringify(found.tos) === "[3,11,19]" && !found.capped);
ok("matchIndex finds the match under a range by binary search", matchIndex(found, 8, 11) === 2 && matchIndex(found, 0, 3) === 1 && matchIndex(found, 8, 10) === 0 && matchIndex(found, 4, 7) === 0);
ok("countMatches reports total and current", JSON.stringify(countMatches(state.update({ selection: { anchor: 16, head: 19 } }).state)) === '{"total":3,"current":3,"capped":false}');
ok("counterText reads '2 of 3' and '3 matches'", counterText(state.update({ selection: { anchor: 8, head: 11 } }).state) === "2 of 3" && counterText(state) === "3 matches");
const many = withQuery(EditorState.create({ doc: "x ".repeat(5000), extensions: [search()] }), "x");
ok("the count caps at 2000", counterText(many) === "2000+ matches" && scanMatches(many).froms.length === 2000);

// The plugin, on a fake view.
const counterEl = { textContent: "", setAttribute() {} };
const panel = { querySelector: (sel) => (sel === ".cm-searchCount" ? counterEl : null), querySelectorAll: () => [], append() {} };
let panelOpen = true;
const view = { state, dom: { isConnected: false, querySelector: (sel) => (panelOpen && sel === ".cm-panel.cm-search" ? panel : null) } };
globalThis.document = { createElement: () => counterEl };
const update = (next, docChanged = false) => { view.state = next; plugin.update({ view, state: next, docChanged }); };

walks = 0;
const plugin = new SearchCounter(view);
ok("opening the panel scans once and shows the count", walks === 1 && counterEl.textContent === "3 matches");
for (const at of [8, 16, 0, 8]) update(state.update({ selection: { anchor: at, head: at + 3 } }).state);
ok("moving the selection (a cursor move or scroll) derives 'n of N' without another scan", walks === 1 && counterEl.textContent === "2 of 3");
update(view.state.update({ changes: { from: 0, insert: "foo " } }).state, true);
ok("a text change scans again", walks === 2 && /of 4$|4 matches/.test(counterEl.textContent));
update(withQuery(view.state, "bar"));
ok("a query change scans again", walks === 3 && /1 match/.test(counterEl.textContent));
update(view.state);
ok("an update with nothing new does not", walks === 3);
panelOpen = false; update(view.state); panelOpen = true; update(view.state);
ok("reopening the panel scans again", walks === 4);

SearchQuery.prototype.getCursor = realGetCursor;
delete globalThis.document;
});
