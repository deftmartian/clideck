// IT — file search in the Files dock (public/js/files-dock/search.js, GET /api/files/search): one request per
// debounce, a stale answer dropped, results replacing the tree and Escape restoring it, click previews and Enter
// pins, the scope chip, re-asking while the index is incomplete, "Include", a session switch restoring the query,
// and revealing a result in the tree. Fake DOM; the engine's /api/files and /api/files/search are stand-ins.
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
const dom = installFakeDom();
const ws = installFakeWs();
const mk = (tag, cls, parent = document.body) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; };
mk("div", "main");
mk("div", "th-actions");
globalThis.location = { href: "http://localhost/", host: "localhost" };
localStorage.setItem("clideck.filesDock.open", "1");

const disk = {
  "/proj": [{ name: "src", kind: "directory" }, { name: "a.txt", kind: "file", size: 5, modified: 1 }],
  "/proj/src": [{ name: "lib", kind: "directory" }, { name: "main.js", kind: "file", size: 12 }],
  "/proj/src/lib": [{ name: "deep", kind: "directory" }, { name: "x.js", kind: "file", size: 4 }],
  "/proj/src/lib/deep": [{ name: "target.js", kind: "file", size: 2 }],
  "/other": [{ name: "o.txt", kind: "file", size: 1 }],
  "/": [{ name: "proj", kind: "directory" }, { name: "other", kind: "directory" }],
};
const listLog = [], searches = [];
let gates = {};            // query -> promise the answer waits for
let answers = {};          // query -> function(params) => answer body
let busyFor = null;
let ignoreAbort = false;   // a server that answers anyway: the client must drop the answer by its own checks
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
const file = (path) => ({ path, rel: path.replace(/^\/proj\//, ""), name: path.split("/").pop(), kind: "file" });
globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.startsWith("/api/files/search?")) {
    const params = Object.fromEntries(new URLSearchParams(text.split("?")[1]));
    searches.push(params);
    if (gates[params.q]) await gates[params.q];
    if (gates[params.q + "@" + params.root]) await gates[params.q + "@" + params.root];
    if (options.signal?.aborted && !ignoreAbort) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (params.q === "neterr") throw new Error("");
    if (busyFor === params.q) return reply(503, { ok: false, error: "busy", message: "busy", retry: true });
    const make = answers[params.q];
    const body = make ? make(params) : { ok: true, root: params.root, results: [], total: 0, more: false, indexed: 3, complete: true, truncated: false, skipped: [] };
    return reply(body.status || 200, body);
  }
  if (text !== "/api/files") return reply(404, {});
  const body = JSON.parse(options.body);
  if (body.action !== "list") return reply(200, { ok: true });
  listLog.push(body.path);
  if (!(body.path in disk)) return reply(400, { ok: false, message: "ENOENT" });
  return reply(200, { ok: true, path: body.path, parent: "/", truncated: false, entries: disk[body.path].filter((e) => body.showHidden || !e.name.startsWith(".")) });
};
const { store } = await import("../public/js/store.js");
const { initFilesDock, openFilesSearch, dockShowing, setCollapsed } = await import("../public/js/fork-files-dock.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = async () => { for (let i = 0; i < 12; i++) await wait(0); };

store.applyEvent({ type: "session.created", sessionId: "S1", provider: "shell", name: "One", cwd: "/proj", live: true, pid: 1 });
store.applyEvent({ type: "session.created", sessionId: "S2", provider: "shell", name: "Two", cwd: "/other", live: true, pid: 2 });
store.setConnected(true);
initFilesDock(); store.select("S1");
const { connectWs } = await import("../public/js/ws.js"); connectWs(); await tick(); await tick();
const root = document.getElementById("files-dock");
const tree = root.querySelector(".fdock-tree"), field = root.querySelector(".fdock-search-input"), results = root.querySelector(".fdock-results");
const chip = root.querySelector(".fdock-chip"), status = root.querySelector(".fdock-search-status");
const rows = () => root.querySelectorAll(".fdock-row"), names = () => rows().map((r) => r.getAttribute("aria-label"));
const hits = () => results.querySelectorAll(".fdock-res").map((r) => r.getAttribute("aria-label"));
const type = (value) => { field.value = value; field._fire("input"); };
const key = (name, init = {}) => field._fire("keydown", { key: name, ...init });
const treeKey = (name, init = {}) => tree._fire("keydown", { key: name, ...init });
const selected = () => rows().find((r) => r.getAttribute("aria-selected") === "true")?.getAttribute("aria-label") || null;
const menuItems = () => document.querySelectorAll(".menu-item");
const pick = async (label) => { menuItems().find((n) => n.textContent.includes(label))._fire("click"); await wait(5); };
const reset = () => { searches.length = 0; ws.clear(); };
const complete = (...items) => () => ({ ok: true, root: "/proj", results: items, total: items.length, more: false, indexed: 10, complete: true, truncated: false, skipped: [] });

ok("the dock is open on the session folder", dockShowing() && names().join() === "src,a.txt");
ok("the field is labelled, announced as a combobox for the listbox, and the chip names the folder", field.getAttribute("aria-label") === "Search file names" && field.getAttribute("role") === "combobox" && results.getAttribute("role") === "listbox" && chip.textContent === "in proj");
ok("results are hidden until there is a query", results.hidden === true && tree.hidden !== true);

// ── typing: one request per debounce, a stale answer dropped ──
answers.main = complete(file("/proj/src/main.js"), { path: "/proj/src/lib", rel: "src/lib", name: "lib", kind: "directory" }, { path: "/proj/link", rel: "link", name: "link", kind: "link", target: "real.js" });
tree.focus(); treeKey("/");
ok("/ in the tree focuses the search field", document.activeElement === field);
reset();
for (const text of ["m", "ma", "mai", "main"]) { type(text); await wait(20); }
ok("the tree gives way to the results at once", tree.hidden === true && results.hidden === false);
ok("nothing is asked until typing pauses", searches.length === 0);
await wait(260); await tick();
ok("one request after the pause, with the dock root, the query and the toggles", searches.length === 1 && searches[0].q === "main" && searches[0].root === "/proj" && searches[0].sessionId === "S1" && searches[0].hidden === "0" && searches[0].all === "0" && searches[0].limit === "100");
ok("results are listed in order, with the link", hits().join() === "src/main.js,src/lib,link");
ok("the status counts them", /3 results/.test(status.textContent));
ok("the first result is active for aria-activedescendant", field.getAttribute("aria-activedescendant") === "fdock-res-0" && results.querySelector(".fdock-res").getAttribute("aria-selected") === "true");
key("ArrowDown"); key("ArrowDown");
ok("Down moves the active result and keeps focus in the field", field.getAttribute("aria-activedescendant") === "fdock-res-2" && document.activeElement === field);
key("ArrowDown"); ok("it stops at the last", field.getAttribute("aria-activedescendant") === "fdock-res-2");
key("ArrowUp"); key("ArrowUp");

// stale: the answer for "old" arrives after the query moved on
let release; gates.old = new Promise((resolve) => { release = resolve; });
answers.old = complete(file("/proj/old.txt")); answers.new = complete(file("/proj/new.txt"));
reset(); type("old"); await wait(200);
type("new"); release(); await wait(260); await tick();
ok("an answer for text that is no longer typed is not drawn", hits().join() === "new.txt" && searches.map((s) => s.q).join() === "old,new");

// ── choosing results ──
type("main"); await wait(260); await tick();
reset();
bubbleFire(results.querySelector(".fdock-res"), "click");
ok("a click previews: content.open for the file, focus stays in the field", ws.sent.filter((m) => m.type === "content.open").length === 1 && ws.last("content.open").path === "/proj/src/main.js" && document.activeElement === field);
reset();
bubbleFire(results.querySelectorAll(".fdock-res")[2], "click");
ok("a click on a link only selects it", !ws.sent.some((m) => m.type === "content.open") && field.getAttribute("aria-activedescendant") === "fdock-res-2");
key("Enter"); await tick();
ok("Enter opens a link by its target's name", ws.sent.some((m) => m.type === "content.open" && m.path === "/proj/link"));
answers.pin = complete(file("/proj/pinned.js"));
type("pin"); await wait(260); await tick(); reset(); key("Enter"); await tick();
ok("Enter on a file opens it (content.open)", ws.last("content.open")?.path === "/proj/pinned.js");
type("main"); await wait(260); await tick();

// ── Escape restores the tree and its selection ──
treeKey("Escape");
tree.focus(); treeKey("ArrowDown"); await tick();
const was = selected();
field.focus();
key("Escape"); await tick();
ok("Escape clears the query, brings the tree back with its selection and moves focus to it", field.value === "" && tree.hidden === false && results.hidden === true && selected() === was && was === "src" && (document.activeElement === tree || document.activeElement.getAttribute("role") === "treeitem"));
ok("the field's clear state: nothing asked for an empty query", !searches.some((s) => s.q === ""));

// ── directory results reveal in the tree, one listing per ancestor ──
answers.deep = complete({ path: "/proj/src/lib/deep", rel: "src/lib/deep", name: "deep", kind: "directory" }, file("/proj/src/lib/deep/target.js"));
field.focus(); type("deep"); await wait(260); await tick();
listLog.length = 0;
bubbleFire(results.querySelectorAll(".fdock-res")[1], "click"); await wait(10);
ok("a click on a file result in a deep folder previews it without leaving the results", results.hidden === false);
bubbleFire(results.querySelectorAll(".fdock-res")[0], "click"); await tick(); await tick();
ok("a directory result clears the search and reveals the folder in the tree", tree.hidden === false && field.value === "" && names().includes("deep") && selected() === "deep");
ok("each closed ancestor was listed once, in order, and the root again is not needed", listLog.slice(0, 2).join() === "/proj/src,/proj/src/lib");
ok("and the ancestors are open", names().join() === "src,lib,deep,x.js,main.js,a.txt");
ok("focus lands on the revealed row", document.activeElement.getAttribute?.("aria-label") === "deep");

// ── incomplete index: ask again while the query is unchanged ──
let calls = 0;
answers.big = () => (++calls < 3 ? { ok: true, root: "/proj", results: [file("/proj/b1.txt")], total: 1, more: false, indexed: calls * 1000, complete: false, truncated: false, skipped: [] }
  : { ok: true, root: "/proj", results: [file("/proj/b1.txt"), file("/proj/b2.txt")], total: 2, more: false, indexed: 3000, complete: true, truncated: false, skipped: ["node_modules"] });
reset(); field.focus(); type("big"); await wait(220); await tick();
ok("an incomplete answer says it is still indexing", /Indexing/.test(status.textContent) && hits().join() === "b1.txt");
await wait(1500); await tick();
ok("it asked again, twice, 600 ms apart, then stopped", searches.length === 3 && hits().join() === "b1.txt,b2.txt");
await wait(800);
ok("a complete answer is not asked for again", searches.length === 3);
ok("the status names what was skipped and offers Include", /Skipped node_modules/.test(status.textContent) && !!status.querySelector(".fdock-link"));
reset(); status.querySelector(".fdock-link")._fire("click"); await tick();
ok("Include asks again with all=1", searches.length === 1 && searches[0].all === "1" && searches[0].q === "big");
await wait(1500);
searches.length = 0;

// ── busy and errors ──
busyFor = "busy"; field.focus(); type("busy"); await wait(260); await tick();
ok("a busy answer is retried and says so", /busy/i.test(status.textContent) && searches.length >= 1);
busyFor = null; await wait(700); await tick();
ok("and the retry succeeds", /No names match/.test(status.textContent));
store.setConnected(false); reset(); type("offline"); await wait(260); await tick();
ok("while disconnected nothing is asked and the status says to reconnect", searches.length === 0 && /Reconnect/.test(status.textContent));
store.setConnected(true);

// ── scope ──
answers.sc = (p) => ({ ok: true, root: p.root, results: [], total: 0, more: false, indexed: 1, complete: true, truncated: false, skipped: [] });
type("sc"); await wait(260); await tick();
reset();
chip._fire("click"); await tick();
ok("the scope menu offers the view, selected, session, parent and Choose folder", ["This view's folder", "Selected folder", "Session folder", "Parent folder", "Choose folder…"].every((l) => menuItems().some((n) => n.textContent.includes(l))));
await pick("Parent folder"); await tick();
ok("choosing the parent searches there at once", searches.length === 1 && searches[0].root === "/" && chip.textContent === "in /");
chip._fire("click"); await tick(); await pick("Session folder"); await tick();
ok("the session folder is a scope too", searches.at(-1).root === "/proj" && chip.textContent === "in proj");
// reroot of the view moves a following scope
key("Escape"); await tick();
bubbleFire(rows().find((r) => r.getAttribute("aria-label") === "deep"), "click"); await tick();
chip._fire("click"); await tick();
ok("a selected folder is offered", menuItems().find((n) => n.textContent.includes("Selected folder"))?.textContent.includes("deep"));
await pick("Selected folder"); await tick();
ok("it becomes the scope", chip.textContent === "in deep");

// ── "Search in this folder" from the tree's context menu ──
field.focus(); key("Escape"); await tick();
reset();
const lib = rows().find((r) => r.getAttribute("aria-label") === "lib");
bubbleFire(lib, "contextmenu", { clientX: 5, clientY: 5 }); await tick();
ok("a folder's context menu offers Search in this folder", menuItems().some((n) => n.textContent.includes("Search in this folder")));
await pick("Search in this folder"); await tick();
ok("it scopes the search to that folder and focuses the field", chip.textContent === "in lib" && document.activeElement === field);
type("sc"); await wait(260); await tick();
ok("and asks there", searches.at(-1)?.root === "/proj/src/lib");

// ── a session switch restores each session's query ──
answers.two = complete(file("/other/o.txt"));
store.select("S2"); await tick();
ok("another session starts with no query", field.value === "" && tree.hidden === false && chip.textContent === "in other");
type("two"); await wait(260); await tick();
store.select("S1"); await tick();
ok("switching back restores the first session's query, scope and results", field.value === "sc" && chip.textContent === "in lib" && tree.hidden === true);
store.select("S2"); await tick();
ok("and the second's", field.value === "two" && hits().join() === "/other/o.txt");

// ── Ctrl+F and the global chord ──
store.select("S1"); await tick(); field.focus(); key("Escape"); await tick();
tree.focus(); treeKey("f", { ctrlKey: true });
ok("Ctrl+F in the tree focuses the field", document.activeElement === field);
tree.focus(); let swallowed = false; treeKey("/", { preventDefault() { swallowed = true; } });
ok("and the key is swallowed", swallowed);
const press = (init) => dom.docFire("keydown", { type: "keydown", key: "p", code: "KeyP", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, target: document.body, preventDefault() {}, stopPropagation() {}, ...init });
tree.focus(); press(); await tick();
ok("Ctrl+Alt+P focuses the field from anywhere", document.activeElement === field);
ok("the field's tooltip shows the chord", /Ctrl\+Alt\+P/.test(field.title));
openFilesSearch();

// ── round 2: what the list is keyed on, stale answers, scope races, failures, the active line, the hidden toggle ──
store.select("S1"); await tick();
chip._fire("click"); await tick(); await pick("This view's folder"); await tick();
ok("(set-up) the search follows the view's folder again", chip.textContent === "in proj");

// a `|` in a name: the list must repaint when only the part after it changes
answers.p1 = complete(file("/proj/a|b.txt")); answers.p2 = complete(file("/proj/a|c.txt"));
field.focus(); type("p1"); await wait(260); await tick();
ok("a name with | in it is listed", hits().join() === "a|b.txt");
type("p2"); await wait(260); await tick();
ok("and repainted when the next answer differs only after the |", hits().join() === "a|c.txt");

// the same file under another scope: other relative path, other folder label
answers.same = (p) => ({ ok: true, root: p.root, results: [{ path: "/proj/src/main.js", rel: p.root === "/proj" ? "src/main.js" : "main.js", name: "main.js", kind: "file" }], total: 1, more: false, indexed: 5, complete: true, truncated: false, skipped: [] });
const dirLabel = () => results.querySelector(".fdock-res-dir")?.textContent ?? null;
type("same"); await wait(260); await tick();
ok("(set-up) a result in a subfolder names its folder", hits().join() === "src/main.js" && dirLabel() === "src");
bubbleFire(rows().find((r) => r.getAttribute("aria-label") === "src"), "contextmenu", { clientX: 5, clientY: 5 }); await tick();
await pick("Search in this folder"); await tick();
ok("a scope change repaints the same file under its new relative path", chip.textContent === "in src" && hits().join() === "main.js" && dirLabel() === null);
chip._fire("click"); await tick(); await pick("This view's folder"); await tick();
ok("and back", hits().join() === "src/main.js" && dirLabel() === "src");

// "Include" is for the folder it was chosen in
// (this server names the skip list even under all=1: the client must not offer Include again once it is on)
answers.inc = (p) => ({ ok: true, root: p.root, results: [], total: 0, more: false, indexed: 1, complete: true, truncated: false, skipped: ["node_modules"] });
type("inc"); await wait(260); await tick();
ok("the view's folder starts on the skip list, though Include was chosen earlier for another scope", searches.at(-1)?.all === "0" && !!status.querySelector(".fdock-link"));
reset(); status.querySelector(".fdock-link")?._fire("click"); await tick();
ok("(set-up) Include asks with all=1", searches.length === 1 && searches[0].all === "1");
ok("with Include on, the status neither names skipped folders nor offers Include", !/Skipped/.test(status.textContent) && !status.querySelector(".fdock-link"));
reset(); chip._fire("click"); await tick(); await pick("Parent folder"); await tick();
ok("a new scope starts on the skip list again", searches.length === 1 && searches[0].all === "0" && searches[0].root === "/" && /Skipped node_modules/.test(status.textContent));
chip._fire("click"); await tick(); await pick("This view's folder"); await tick();

// stale answers: the same text from before a scope change, and an answer for a session no longer shown
ignoreAbort = true;
let releaseOld; gates["race@/proj"] = new Promise((resolve) => { releaseOld = resolve; });
answers.race = (p) => complete(file(p.root === "/proj" ? "/proj/old-scope.txt" : "/proj/new-scope.txt"))();
type("race"); await wait(260); await tick();
chip._fire("click"); await tick(); await pick("Parent folder"); await tick();
ok("(set-up) the new scope's answer is drawn", hits().join() === "new-scope.txt");
releaseOld(); await tick(); await tick();
ok("an older answer for the same text, from before the scope changed, is dropped", hits().join() === "new-scope.txt");
chip._fire("click"); await tick(); await pick("This view's folder"); await tick();

let releaseSwap; gates.swap = new Promise((resolve) => { releaseSwap = resolve; });
answers.swap = complete(file("/proj/swapped.txt"));
type("swap"); await wait(260); await tick();
store.select("S2"); await tick();
releaseSwap(); await tick(); await tick();
ok("an answer for a session no longer shown is not drawn over the one shown", field.value === "two" && hits().join() === "/other/o.txt");
reset(); store.select("S1"); await tick(); await tick();
ok("it is kept for its own session and shown on return without asking again", field.value === "swap" && hits().join() === "swapped.txt" && searches.length === 0);

// an incomplete answer that lands while the dock is shut does not schedule another ask
let releaseHide; gates.hide = new Promise((resolve) => { releaseHide = resolve; });
answers.hide = () => ({ ok: true, root: "/proj", results: [file("/proj/h1.txt")], total: 1, more: false, indexed: 5, complete: false, truncated: false, skipped: [] });
type("hide"); await wait(260); await tick();
setCollapsed(true); await tick();
reset(); releaseHide(); await wait(900); await tick();
ok("an incomplete answer that lands while the dock is shut does not ask again", searches.length === 0);
answers.hide = complete(file("/proj/h1.txt"));
setCollapsed(false); await tick(); await tick();
ok("opening the dock asks again for it", searches.length === 1 && searches[0].q === "hide" && hits().join() === "h1.txt");

// failures
answers.err = () => ({ ok: false, status: 500, error: "files_failed", message: "Disk on fire" });
type("err"); await wait(260); await tick();
ok("a failed search says why and lists nothing", status.textContent === "Disk on fire" && hits().length === 0 && results.hidden === false);
type("neterr"); await wait(260); await tick();
ok("a failure without a message says Search failed.", status.textContent === "Search failed." && hits().length === 0);

// the active line on a shorter answer for the same text
let clampCalls = 0;
answers.clamp = () => (++clampCalls === 1
  ? { ok: true, root: "/proj", results: [file("/proj/c1.txt"), file("/proj/c2.txt"), file("/proj/c3.txt")], total: 3, more: false, indexed: 5, complete: false, truncated: false, skipped: [] }
  : complete(file("/proj/c1.txt"), file("/proj/c2.txt"))());
type("clamp"); await wait(260); await tick();
key("ArrowDown"); key("ArrowDown");
ok("(set-up) the third result is active", field.getAttribute("aria-activedescendant") === "fdock-res-2");
await wait(700); await tick();
ok("a shorter answer moves the active result onto its last line", hits().join() === "c1.txt,c2.txt" && field.getAttribute("aria-activedescendant") === "fdock-res-1");

// a scope chosen from a menu opened for one session, picked after switching to another
reset();
chip._fire("click"); await tick();
store.select("S2"); await tick();
await pick("Parent folder"); await tick();
ok("a scope chosen for a session no longer shown leaves the shown one alone", chip.textContent === "in other" && field.value === "two" && hits().join() === "/other/o.txt" && searches.length === 0);
store.select("S1"); await tick(); await tick();
ok("the session it was for has it on return, and asks there", chip.textContent === "in /" && searches.at(-1)?.root === "/" && searches.at(-1)?.q === "clamp");
chip._fire("click"); await tick(); await pick("This view's folder"); await tick(); await wait(50);

// the hidden-files toggle: the shown session asks again at once, another one when it is shown next
store.select("S2"); await tick();
const hiddenButton = root.querySelectorAll(".fdock-btn").find((b) => b.getAttribute("aria-label") === "Show hidden files");
reset(); hiddenButton._fire("click"); await tick();
ok("the hidden toggle asks the shown session's search again", searches.length === 1 && searches[0].q === "two" && searches[0].hidden === "1");
reset(); store.select("S1"); await tick(); await tick();
ok("and the other session's when it is shown, with the new setting", searches.length === 1 && searches[0].q === "clamp" && searches[0].hidden === "1");
hiddenButton._fire("click"); await tick(); await wait(50);
ignoreAbort = false;

// "Include" acts on the session shown, even when the status line it sits in reads the same in both sessions
answers.dup = (p) => ({ ok: true, root: p.root, results: [{ path: p.root + "/dup.txt", rel: "dup.txt", name: "dup.txt", kind: "file" }], total: 1, more: false, indexed: 1, complete: true, truncated: false, skipped: ["node_modules"] });
store.select("S1"); await tick(); field.focus(); type("dup"); await wait(260); await tick();
store.select("S2"); await tick(); field.focus(); type("dup"); await wait(260); await tick();
ok("(set-up) both sessions show the same status with Include", status.textContent.startsWith("1 result. Skipped node_modules.") && !!status.querySelector(".fdock-link"));
store.select("S1"); await tick(); await tick();
ok("(set-up) switching shows the first session's answer, same status", field.value === "dup" && hits().join() === "dup.txt" && !!status.querySelector(".fdock-link"));
reset(); status.querySelector(".fdock-link")._fire("click"); await tick();
ok("Include after a session switch asks for the session shown", searches.length === 1 && searches[0].sessionId === "S1" && searches[0].all === "1" && searches[0].root === "/proj");
ok("and turns Include on for it: the status no longer offers it", !/Skipped/.test(status.textContent) && !status.querySelector(".fdock-link"));
reset(); store.select("S2"); await tick(); await tick();
ok("the other session is still on the skip list", field.value === "dup" && /Skipped node_modules/.test(status.textContent) && !!status.querySelector(".fdock-link") && searches.every((s) => s.all === "0"));

const failed = checks.filter(([, pass]) => !pass);
if (failed.length) { console.log(`\nFAIL: ${failed.length}/${checks.length}`); process.exit(1); }
console.log(`\nPASS: ${checks.length}/${checks.length}`);
process.exit(0);
