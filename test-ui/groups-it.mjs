// IT — tab groups (fork-groups.js). A group is a grid column, never a container: moving a tab must not change
// any body's parent, the agent terminal may sit in any group, an emptied group collapses, a session switch fronts
// the terminal in its own group only, narrow and mobile widths merge for display without touching the saved
// layout, and a reconnect's replay puts every tab back without moving focus.
import { installFakeDom } from "./fakedom.mjs";
const dom = installFakeDom();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "rp");
const paneTabs = mk("div", "pane-tabs"), paneBody = mk("div", "pane-body");
const termPanel = mk("div", "term-panel", paneBody); mk("div", "term", termPanel);
const WIDE = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
paneBody._rect = WIDE;
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0" });
globalThis.location = { href: "http://localhost/", host: "localhost" };
const fetched = [];
globalThis.fetch = async (url) => { fetched.push(url); return { ok: true, text: async () => "Body of " + url, json: async () => ({}) }; };

const resizeCallbacks = [];
globalThis.ResizeObserver = class { constructor(fn) { resizeCallbacks.push(fn); } observe() {} };

const { store } = await import("../public/js/store.js");
const dock = await import("../public/js/ui/content-dock.js");
const { initContentDock, presentInDock, showTerminalTab, getActiveViewerText, getActiveViewerTextSnapshot, closeActiveTab } = dock;
const { __flushGroupsForTest, __blurPollActiveForTest } = await import("../public/js/fork-groups.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.applyEvent({ type: "session.created", sessionId: "OTHER", provider: "shell", cwd: "/tmp", live: true, pid: 2 });
store.select("S"); initContentDock();
const doc = (id, extra = {}) => presentInDock({ sessionId: "S", contentId: id, kind: "text", name: id + ".txt", url: "/content/" + id, ...extra });

const strips = () => paneBody._childList.filter((n) => n._cls.has("cd-group-strip"));
const dividers = () => paneBody._childList.filter((n) => n._cls.has("cd-group-divider"));
const tabsOf = (strip) => strip._childList.filter((n) => n._cls.has("cd-tab")).map((t) => (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId));
const onOf = (strip) => { const t = strip._childList.find((n) => n._cls.has("cd-tab") && n._cls.has("on")); return t ? (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId) : null; };
const layout = () => strips().map((s) => tabsOf(s).join(",")).join(" | ");
const tabEl = (id) => document.querySelectorAll(".cd-tab").find((t) => (id === "T" ? t._cls.has("cd-tab-term") : t.dataset.itemId === id));
const menuFor = (id) => { tabEl(id)._fire("contextmenu", { clientX: 10, clientY: 10 }); return [...document.querySelectorAll(".menu-item")]; };
const choose = (id, label) => { const row = menuFor(id).find((n) => n.textContent === label); if (!row) throw new Error("no menu row " + label + " for " + id); row._fire("click"); };
const click = (id) => { tabEl(id)._fire("click"); };
const focusedIndex = () => strips().findIndex((s) => s._cls.has("focused"));
const saved = () => JSON.parse(localStorage.getItem("clideck.groups.v1:S") || "null");
const key = (code, extra = {}) => dom.winFire("keydown", { ctrlKey: true, altKey: true, code, stopPropagation() {}, ...extra });

// ── one group is the upstream pane ──
doc("A"); doc("B"); await tick();
ok("one group: the strip is #pane-tabs and there is no grid", !paneTabs.hidden && !paneBody._cls.has("cd-grouped") && strips().length === 0 && tabsOf(paneTabs).join() === "T,A,B");
ok("one group: nothing is stored", localStorage.getItem("clideck.groups.v1:S") === null);
let terminalShown = 0;
dock.onTerminalTabShown(() => { terminalShown++; });
click("T"); await tick();
const shownBefore = terminalShown;
paneBody._rect = { ...WIDE, width: 500, right: 500 }; resizeCallbacks.forEach((fn) => fn());
paneBody._rect = WIDE; resizeCallbacks.forEach((fn) => fn());
ok("one group: crossing a width threshold does not re-render or refocus the terminal", shownBefore > 0 && terminalShown === shownBefore);
const bodies = () => paneBody._childList.filter((n) => n !== termPanel && !n._cls.has("cd-group-strip") && !n._cls.has("cd-group-divider"));
click("A"); click("B"); await tick();
const [nodeA, nodeB] = bodies();
ok("both documents are mounted in #pane-body", !!nodeA && !!nodeB && nodeA.parentNode === paneBody && nodeB.parentNode === paneBody);

// ── move a document into a new group ──
let rows = menuFor("B").map((n) => n.textContent);
ok("a wide pane offers group moves after the close rows", rows.join("|") === "Copy file path|Close this tab|Close tabs to the right|Close all tabs|Move to new group");
choose("B", "Move to new group");
ok("moving B makes two groups: [Terminal, A] and [B]", layout() === "T,A | B");
ok("#pane-tabs hides and #pane-body becomes the grid", paneTabs.hidden && paneBody._cls.has("cd-grouped") && dividers().length === 1);
ok("moving a tab never changes any body's parent", nodeA.parentNode === paneBody && nodeB.parentNode === paneBody && termPanel.parentNode === paneBody && bodies().length === 2);
ok("B's body is the same node, now in column 3", bodies()[1] === nodeB && nodeB.style.gridColumn === "3" && !nodeB.hidden);
ok("the moved tab's group takes focus", focusedIndex() === 1);
ok("and the keyboard moves into the moved document", document.activeElement === nodeB);
ok("the group B left shows its neighbour", onOf(strips()[0]) === "A" && !nodeA.hidden && nodeA.style.gridColumn === "1");
ok("the grid splits the pane evenly with a 5px divider", paneBody.style.gridTemplateColumns === "minmax(0,0.5fr) 5px minmax(0,0.5fr)");

// ── focused versus visible ──
click("T"); await tick();
ok("clicking the Terminal tab fronts it in group 1 and focuses group 1", onOf(strips()[0]) === "T" && !termPanel.hidden && termPanel.style.gridColumn === "1" && focusedIndex() === 0);
ok("B is still on screen in group 2", !nodeB.hidden && onOf(strips()[1]) === "B");
ok("a visible document in another group is readable by id", (await getActiveViewerText("B")) === "Body of /content/B");
ok("a hidden document is not", (await getActiveViewerText("A")) === "");
ok("the no-id snapshot reads the focused group: the terminal", (await getActiveViewerTextSnapshot()) === null);
ok("Close Tab with the terminal focused closes nothing", closeActiveTab() === false && layout() === "T,A | B");
ok("each group strip carries its own document tools", strips()[0].querySelector(".cd-viewer-actions") === null && !!strips()[1].querySelector(".cd-dock-refresh"));

// ── the terminal can live in any group ──
choose("T", "Move to group 2");
ok("the terminal moves into group 2, first in its strip", layout() === "A | T,B");
ok("it is visible there and the group is focused", !termPanel.hidden && termPanel.style.gridColumn === "3" && onOf(strips()[1]) === "T" && focusedIndex() === 1);
ok("group 1 shows A", !nodeA.hidden && onOf(strips()[0]) === "A");

// ── session switch fronts the terminal in its own group only ──
click("B"); await tick();
ok("B is fronted in the terminal's group", onOf(strips()[1]) === "B" && termPanel.hidden);
click("A"); await tick();
ok("clicking A focuses group 1", focusedIndex() === 0);
store.select("OTHER"); store.select("S"); await tick();
ok("returning to the session fronts the terminal in its own group", onOf(strips()[1]) === "T" && !termPanel.hidden && focusedIndex() === 1);
ok("the other group keeps its tab", onOf(strips()[0]) === "A" && !nodeA.hidden);
showTerminalTab();
ok("showTerminalTab with the terminal already in front changes nothing", layout() === "A | T,B" && focusedIndex() === 1);

// ── a new document opens beside the terminal without taking focus ──
doc("C"); await tick();
ok("a new document opens in the group beside the terminal", layout() === "A,C | T,B" && onOf(strips()[0]) === "C");
ok("and does not take focus", focusedIndex() === 1 && !termPanel.hidden);

// ── closing is scoped to the group ──
rows = menuFor("A").map((n) => n.textContent);
ok("a document menu lists the other group and merge", rows.includes("Move to group 2") && rows.includes("Merge all groups") && !rows.includes("Move to group 1"));
choose("A", "Close tabs to the right");
ok("close to the right stays inside the group", layout() === "A | T,B");

// ── the last tab leaving a group collapses it ──
choose("A", "Move to group 2");
ok("moving the last tab out collapses its group back to one strip", strips().length === 0 && !paneTabs.hidden && !paneBody._cls.has("cd-grouped") && tabsOf(paneTabs).join() === "T,A,B");
ok("one group again: every body's grid column is cleared", bodies().every((n) => !n.style.gridColumn) && !termPanel.style.gridColumn);
ok("one group again: the stored layout is removed", (__flushGroupsForTest(), saved() === null));

// ── keyboard ──
const termEl = document.getElementById("term");
click("T"); await tick();
document.activeElement = termEl;                 // typing in the terminal
key("Backslash");
ok("Ctrl+Alt+\\ while typing in the terminal moves the most recent document to a new group", layout() === "T,B | A");
ok("group focus stays with the keyboard, on the terminal's group", focusedIndex() === 0 && onOf(strips()[0]) === "T");
ok("so Cmd+W closes nothing and the no-id snapshot reads the terminal", closeActiveTab() === false && (await getActiveViewerTextSnapshot()) === null && layout() === "T,B | A");
key("Period");
ok("Ctrl+Alt+. focuses the next group and moves the keyboard into its document", focusedIndex() === 1 && document.activeElement === nodeA);
key("Period");
ok("Ctrl+Alt+. cycles back to the terminal's group", focusedIndex() === 0 && onOf(strips()[0]) === "T");
key("Backslash", { getModifierState: (m) => m === "AltGraph" });
ok("AltGr is never taken for the shortcut", layout() === "T,B | A");
document.activeElement = termEl;
key("Backslash");
ok("a second Ctrl+Alt+\\ makes a third group, focus still on the terminal", layout() === "T | B | A" && dividers().length === 2 && focusedIndex() === 0);
rows = menuFor("A").map((n) => n.textContent);
ok("at three groups a new group is refused", menuFor("A").find((n) => n.textContent === "Move to new group").disabled === true && rows.includes("Move to group 1"));

// ── dividers ──
const before = paneBody.style.gridTemplateColumns;
dividers()[0]._fire("keydown", { key: "ArrowRight", preventDefault() {} });
ok("an arrow key on a divider resizes its neighbours", paneBody.style.gridTemplateColumns !== before && paneBody.style.gridTemplateColumns === "minmax(0,0.29fr) 5px minmax(0,0.21fr) 5px minmax(0,0.5fr)");
dividers()[0]._fire("dblclick", {});
ok("double-click equalises", paneBody.style.gridTemplateColumns === "minmax(0,0.3333fr) 5px minmax(0,0.3333fr) 5px minmax(0,0.3333fr)");

// ── narrow and mobile merge for display only ──
__flushGroupsForTest();
const stored = JSON.stringify(saved());
ok("three groups are stored", saved() && saved().groups.length === 3);
paneBody._rect = { ...WIDE, width: 700, right: 700 };
store.select("OTHER"); store.select("S"); await tick();
ok("at 700px two groups show; the third merges into the second", layout() === "T | A,B");
paneBody._rect = { ...WIDE, width: 500, right: 500 };
store.select("OTHER"); store.select("S"); await tick();
ok("at 500px one strip shows every tab, in #pane-tabs", strips().length === 0 && !paneTabs.hidden && tabsOf(paneTabs).join() === "T,A,B");
ok("narrow: no group moves are offered", !menuFor("A").some((n) => n.textContent.startsWith("Move")));
click("A"); await tick();
ok("narrow: selecting a tab of a merged group shows it", onOf(paneTabs) === "A" && termPanel.hidden && !nodeA.hidden);
__flushGroupsForTest();
ok("narrow: the saved layout keeps its three groups", saved() && saved().groups.length === 3 && JSON.stringify(saved().groups.map((g) => g.tabs)) === JSON.stringify(JSON.parse(stored).groups.map((g) => g.tabs)));
paneBody._rect = WIDE;
document.body.classList.add("mobile-ui");
store.select("OTHER"); store.select("S"); await tick();
ok("mobile: one strip even when wide", strips().length === 0 && !paneTabs.hidden && tabsOf(paneTabs).join() === "T,A,B");
document.body.classList.remove("mobile-ui");
store.select("OTHER"); store.select("S"); await tick();
ok("wide again: the three groups come back", layout() === "T | B | A" && paneTabs.hidden);

// ── save → reset → replay ──
click("B"); await tick();
ok("B's group is focused before the reconnect", focusedIndex() === 1);
__flushGroupsForTest();
const beforeReset = JSON.stringify(saved());
store.reset();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.applyEvent({ type: "session.created", sessionId: "OTHER", provider: "shell", cwd: "/tmp", live: true, pid: 2 });
store.select("S");
for (const id of ["A", "B"]) doc(id, { replay: true });
await tick();
ok("replay puts every tab back in its group", layout() === "T | B | A");
ok("replay does not move focus", focusedIndex() === 1 && onOf(strips()[1]) === "B");
ok("replayed bodies are mounted, not moved later", bodies().every((n) => n.parentNode === paneBody));
__flushGroupsForTest();
ok("the stored layout is unchanged by the reconnect", JSON.stringify(saved()) === beforeReset);

// ── a reload restores a layout and drops keys that never come back ──
localStorage.setItem("clideck.groups.v1:R", JSON.stringify({ dir: "row", sizes: [0.6, 0.2, 0.2], term: 1, focus: 1,
  groups: [{ active: "R1", tabs: ["R1", "ghost"] }, { active: "terminal", tabs: ["terminal"] }, { active: "R2", tabs: ["R2"] }] }));
store.applyEvent({ type: "session.created", sessionId: "R", provider: "shell", cwd: "/tmp", live: true, pid: 3 });
store.select("R");
presentInDock({ sessionId: "R", contentId: "R2", kind: "text", name: "r2", url: "/content/R2", replay: true });
presentInDock({ sessionId: "R", contentId: "R1", kind: "text", name: "r1", url: "/content/R1", replay: true });
await tick();
ok("a saved layout is rebuilt from replayed tabs, in saved order", layout() === "R1 | T | R2");
ok("its focus and sizes come back", focusedIndex() === 1 && onOf(strips()[1]) === "T" && paneBody.style.gridTemplateColumns === "minmax(0,0.6fr) 5px minmax(0,0.2fr) 5px minmax(0,0.2fr)");
dividers()[1]._fire("keydown", { key: "ArrowLeft", preventDefault() {} });
__flushGroupsForTest();
const r = JSON.parse(localStorage.getItem("clideck.groups.v1:R"));
ok("the next save drops a saved key that never arrived", r && r.groups[0].tabs.join() === "R1" && !JSON.stringify(r).includes("ghost"));
store.applyEvent({ type: "session.closed", sessionId: "R" });
ok("closing the session removes its stored layout", localStorage.getItem("clideck.groups.v1:R") === null);

// ── a reconnect that keeps a workspace tab restores around it, in saved strip order ──
store.select("S"); await tick();
click("B"); await tick();
dock.openWorkspaceTab("$core", { id: "files", title: "Files", build: () => document.createElement("div") });
await tick();
const W = "workspace:$core/files";
ok("a workspace opens in the focused group", layout() === "T | B," + W + " | A" && focusedIndex() === 1 && onOf(strips()[1]) === W);
click("B"); await tick();
__flushGroupsForTest();
store.reset();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.select("S");
await tick();
ok("during the reconnect the kept workspace holds its group", layout() === "T | " + W);
for (const id of ["A", "B"]) doc(id, { replay: true });
await tick();
ok("replayed tabs return around it, in their saved strip order", layout() === "T | B," + W + " | A");
ok("and the group's saved active tab and focus come back", onOf(strips()[1]) === "B" && focusedIndex() === 1);

// ── a file dropped on a group's strip opens in that group ──
strips()[2]._rect = { left: 800, right: 1200, top: 0, bottom: 40, width: 400, height: 40 };
dock.armTabDrop(true);
ok("every group strip is armed for a drop", strips().every((strip) => strip._cls.has("drop-armed")));
ok("hovering a strip is not a drop", dock.overTabDrop(900, 20) === true && strips()[2]._cls.has("drop-over") && !strips()[1]._cls.has("drop-over"));
dom.winFire("drop", { dataTransfer: { files: [{ name: "D.txt" }, { name: "E.txt" }] } });
dock.overTabDrop(900, 20);                       // drop.js reads the target while handling the drop
dock.armTabDrop(false);
doc("D"); await tick();
ok("the dropped document opens in that strip's group without taking focus", layout() === "T | B," + W + " | A,D" && onOf(strips()[2]) === "D" && focusedIndex() === 1);
click(W); click("B"); await tick();             // the second group now last showed a document
doc("E", { reportErrors: true }); await tick();
ok("an agent's show with a dropped file's name still opens beside the terminal", layout() === "T | B," + W + ",E | A,D");
doc("F"); await tick();
ok("so does any other document", layout() === "T | B," + W + ",E,F | A,D" && focusedIndex() === 1);

// ── S3: read-along, Reload, header actions, plugin frames, drag reorder, focus from frames ──
globalThis.Highlight = class { constructor() { this.ranges = []; } add(r) { this.ranges.push(r); } clear() { this.ranges = []; } };
globalThis.CSS = { highlights: new Map() };
document.createRange = () => ({ setStart(n, o) { this.start = [n, o]; }, setEnd(n, o) { this.end = [n, o]; } });
const { startReadAlong, updateReadAlong, stopReadAlong } = await import("../public/js/ui/read-along.js");
const { registerAction } = await import("../public/js/ui/action-registry.js");
store.applyEvent({ type: "session.created", sessionId: "Q", provider: "shell", cwd: "/tmp", live: true, pid: 4 });
store.select("Q");
const qdoc = (id, extra = {}) => presentInDock({ sessionId: "Q", contentId: id, kind: "text", name: id + ".txt", url: "/content/" + id, ...extra });
qdoc("Q1"); qdoc("Q2"); await tick();
choose("Q2", "Move to new group"); await tick();
click("T"); await tick();
paneBody._rect = { ...WIDE, width: 700, right: 700 }; resizeCallbacks.forEach((fn) => fn());
ok("Move to new group is disabled when the pane already shows all the groups it fits", menuFor("Q1").find((n) => n.textContent === "Move to new group").disabled === true);
paneBody._rect = WIDE; resizeCallbacks.forEach((fn) => fn()); await tick();
ok("setup: Q2 visible in an unfocused group", layout() === "T,Q1 | Q2" && focusedIndex() === 0 && onOf(strips()[1]) === "Q2");
const cue = { start: 0, end: 1, textStart: 0, textEnd: 4 };
ok("read-along starts on a visible document in an unfocused group", startReadAlong({ surface: "viewer", sessionId: "Q", contentId: "Q2", sourceText: "Body of /content/Q2", cues: [cue] }) === true);
updateReadAlong(0.5);
ok("and marks its words", CSS.highlights.get("read-along")?.ranges.length === 1);
stopReadAlong();
ok("a hidden document in the same pane is not read along", startReadAlong({ surface: "viewer", sessionId: "Q", contentId: "Q1", sourceText: "Body of /content/Q1", cues: [cue] }) === false);

click("Q1"); click("T"); await tick();
const q1Node = bodies().find((n) => n.hidden), q2Node = bodies().find((n) => !n.hidden);
fetched.length = 0;
strips()[1].querySelector(".cd-dock-refresh")._fire("click"); await tick();
ok("Reload on an unfocused strip reloads that strip's document only", fetched.length === 1 && fetched[0].startsWith("/content/Q2?r=") && q2Node.parentNode === null && q1Node.parentNode === paneBody && focusedIndex() === 0);

click("Q1"); await tick();
const actionCalls = [];
const unregister = registerAction("reader", { id: "read-doc", label: "Read", icon: "R", placements: ["viewer.header"], hasWhen: true },
  async (method, id, context) => { if (method === "match-action") return true; actionCalls.push(context.content.id); return true; });
await tick();
const actionIn = (strip) => strip.querySelector(".cd-viewer-plugin-slot .cd-viewer-action");
ok("async header actions land in each visible document's strip", !!actionIn(strips()[0]) && !!actionIn(strips()[1]));
actionIn(strips()[1])._fire("click"); await tick();
actionIn(strips()[0])._fire("click"); await tick();
ok("each strip's action acts on its own document", actionCalls.join() === "Q2,Q1");
unregister(); await tick();

dock.openWorkspaceTab("plug", { id: "w1", title: "W1", src: "/plugins/plug/public/w1.html" }); await tick();
click("Q2"); await tick();
dock.openWorkspaceTab("plug", { id: "w2", title: "W2", src: "/plugins/plug/public/w2.html" }); await tick();
const P1 = "workspace:plug/w1", P2 = "workspace:plug/w2";
ok("setup: one plugin frame visible in each group", layout() === "T,Q1," + P1 + " | Q2," + P2 && onOf(strips()[0]) === P1 && onOf(strips()[1]) === P2);
const pframes = paneBody._childList.filter((n) => n._clideckPluginFrame);
const posts = [];
pframes.forEach((frame, i) => { frame.contentWindow = { postMessage: (m) => { if (m.type === "clideck.visible") posts.push("w" + (i + 1) + ":" + m.data.visible); } }; });
ok("both plugin frames are shown", pframes.length === 2 && pframes.every((f) => !f.hidden));
click(P1); await tick(); click(P2); await tick(); click(P2); await tick();
ok("unrelated renders never flap a visible frame", posts.length === 0);
click("Q1"); await tick();
click(P1); await tick();
ok("hiding and showing one frame tells only that frame", posts.join() === "w1:false,w1:true");

qdoc("Q3"); await tick();
click("Q1"); await tick();
const strip2 = strips()[1];
ok("setup: a strip without the Terminal tab, its group unfocused", tabsOf(strip2).join() === "Q2," + P2 + ",Q3" && focusedIndex() === 0);
const dragTabs = strip2._childList.filter((n) => n.dataset.itemId);
dragTabs.forEach((t, i) => { t.offsetLeft = i * 200; });
strip2.scrollLeft = 0; strip2._rect = { left: 0, right: 1000, top: 0, bottom: 40, width: 1000, height: 40 };
const pe = (o) => ({ button: 0, pointerId: 1, preventDefault() {}, ...o });
strip2._fire("pointerdown", pe({ target: dragTabs[0], clientX: 10 }));
strip2._fire("pointermove", pe({ target: dragTabs[0], clientX: 260 }));
strip2._fire("pointerup", pe({ target: dragTabs[0], clientX: 260 }));
await tick();
ok("dragging a tab reorders it within its group strip", tabsOf(strips()[1]).join() === P2 + ",Q2,Q3" && tabsOf(strips()[0]).join() === "T,Q1," + P1);
ok("and the dragged tab's group takes focus", focusedIndex() === 1 && onOf(strips()[1]) === "Q2");

qdoc("H", { kind: "html" }); await tick();
click("Q1"); await tick();
const hFrame = paneBody.querySelectorAll("iframe").find((f) => f._cls.has("ct-frame"));
const hWin = { postMessage() {} };
hFrame.contentWindow = hWin;
dom.winFire("message", { source: hWin, data: { ck: "pointer" } });
ok("a pointer inside a preview focuses the preview's group", focusedIndex() === 1 && onOf(strips()[1]) === "H");
click(P1); await tick();
ok("setup: focus back on the first group", focusedIndex() === 0);
document.activeElement = pframes[0];
dom.winFire("blur");
await new Promise((resolve) => setTimeout(resolve, 20));
click(P2); click(P1); await tick();
document.activeElement = paneBody.querySelectorAll("iframe").find((f) => f._clideckPluginFrame && f !== pframes[0] && !f.hidden) || null;
await new Promise((resolve) => setTimeout(resolve, 400));
ok("moving from one frame straight into another moves group focus", focusedIndex() === 1);
dom.winFire("focus");

// ── merge ──
store.select("S"); await tick();
choose("A", "Merge all groups");
__flushGroupsForTest();
ok("merge all groups returns to the single upstream strip", strips().length === 0 && !paneTabs.hidden && tabsOf(paneTabs).join() === "T,B," + W + ",A,D,E,F" && saved() === null);
ok("after everything, every body is still a direct child of #pane-body", termPanel.parentNode === paneBody && bodies().length > 0 && bodies().every((n) => n.parentNode === paneBody));

// ── B3: divider drag Escape/blur cancel & narrow clamp ──
choose("D", "Move to new group"); await tick();
const beforeEscapeDiv = paneBody.style.gridTemplateColumns;
dividers()[0]._fire("pointerdown", { button: 0, pointerId: 9, clientX: 600, preventDefault() {} });
ok("divider drag creates ghost and marks divider dragging", !!paneBody.querySelector(".cd-group-ghost") && dividers()[0]._cls.has("dragging"));
dom.winFire("pointermove", { pointerId: 9, clientX: 760 });
dom.winFire("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
ok("Escape cancels divider drag cleanly without changing sizes", !paneBody.querySelector(".cd-group-ghost") && !dividers()[0]._cls.has("dragging") && paneBody.style.gridTemplateColumns === beforeEscapeDiv);
dividers()[0]._fire("pointerdown", { button: 0, pointerId: 10, clientX: 600, preventDefault() {} });
dom.winFire("blur", {});
ok("window blur cancels divider drag cleanly", !paneBody.querySelector(".cd-group-ghost") && !dividers()[0]._cls.has("dragging"));

// ── B5: merged column keeps its shown group on Ctrl+Alt+. and strip click ──
choose("E", "Move to new group"); await tick();
click("D"); await tick();   // group 1 (D) is more recent than group 2 (E)
click("E"); await tick();   // now group 2 (E) is more recent than group 1 (D)
click("T"); await tick();   // focus group 0 (T)
paneBody._rect = { ...WIDE, width: 700, right: 700 }; resizeCallbacks.forEach((fn) => fn()); await tick();
ok("merged column shows the most recently active group (E)", onOf(strips()[1]) === "E");
key("Period"); await tick();
ok("Ctrl+Alt+. into merged column keeps E active instead of flipping to D", focusedIndex() === 1 && onOf(strips()[1]) === "E");
paneBody._rect = WIDE; resizeCallbacks.forEach((fn) => fn()); await tick();

// ── B6: store.reset() prunes per group and preserves kept workspace tab without clobbering ──
choose(W, "Move to group 2"); await tick();
click("D"); await tick();   // D is active in group 2 beside kept workspace W; D will be pruned on reset
store.reset();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.select("S"); await tick();
ok("after reset keeping only workspace tab, workspace survives as active tab in its own group",
  layout() === "T | " + W && onOf(strips()[1]) === W);

// ── B8: pooled strips clear drop-armed/drop-over on teardown ──
doc("X1"); await tick();
choose("X1", "Move to new group"); await tick();
const pooledStrip = strips()[1];
dock.armTabDrop(true);
ok("strip gets drop-armed while armed", pooledStrip._cls.has("drop-armed"));
choose("X1", "Merge all groups"); await tick();
ok("teardown clears drop-armed and drop-over from pooled strips", !pooledStrip._cls.has("drop-armed") && !pooledStrip._cls.has("drop-over"));
dock.armTabDrop(false);

// ── R2: blurPoll does not run without a visible iframe and stops on hidden/teardown ──
choose("X1", "Move to new group"); await tick();
dom.winFire("blur");
ok("blurPoll does not run when no visible iframe exists", __blurPollActiveForTest() === false);
doc("H2", { kind: "html" }); await tick();
dom.winFire("blur");
ok("blurPoll starts when a visible iframe exists on blur", __blurPollActiveForTest() === true);
Object.defineProperty(document, "hidden", { configurable: true, value: true });
dom.docFire("visibilitychange");
ok("blurPoll stops when document becomes hidden", __blurPollActiveForTest() === false);
Object.defineProperty(document, "hidden", { configurable: true, value: false });
dom.winFire("focus");

// ── U5: Ctrl+Alt+. onto HTML preview focuses wrapper .cd-html, not inner iframe ──
click("T"); await tick();
key("Period"); await tick();
const htmlWrapper = paneBody.querySelector(".cd-html");
ok("Ctrl+Alt+. onto HTML preview focuses wrapper .cd-html rather than trapping inside iframe",
  focusedIndex() === 1 && document.activeElement === htmlWrapper);

// ── R3: sessions.inventory sweeps orphaned localStorage keys ──
localStorage.setItem("clideck.groups.v1:ORPHAN", JSON.stringify({ dir: "row", sizes: [0.5, 0.5], term: 0, focus: 0, groups: [{ active: "terminal", tabs: ["terminal"] }, { active: "a", tabs: ["a"] }] }));
store.applyEvent({ type: "sessions.inventory", ids: ["S"] });
ok("sessions.inventory sweeps orphaned group layouts from localStorage", localStorage.getItem("clideck.groups.v1:ORPHAN") === null);

// ── R4: closePluginTabs does not yank focus off Terminal ──
dock.openWorkspaceTab("tmp-plug", { id: "tw", title: "TW", src: "/plugins/tmp-plug/public/tw.html" }); await tick();
click("T"); await tick();
dock.closePluginTabs("tmp-plug"); await tick();
ok("closePluginTabs keeps Terminal active when Terminal was focused", onOf(strips()[0]) === "T" && focusedIndex() === 0);

// ── R5: drop queue handles rapid drops onto two strips & ignores .side-term drops ──
strips()[0]._rect = { left: 0, right: 600, top: 0, bottom: 40, width: 600, height: 40 };
strips()[1]._rect = { left: 600, right: 1200, top: 0, bottom: 40, width: 600, height: 40 };
dock.armTabDrop(true);
dom.winFire("drop", { dataTransfer: { files: [{ name: "DROP1.txt" }] } });
dock.overTabDrop(100, 20);
dom.winFire("drop", { dataTransfer: { files: [{ name: "DROP2.txt" }] } });
dock.overTabDrop(700, 20);
dock.armTabDrop(false);
doc("DROP1"); doc("DROP2"); await tick();
ok("drop queue delivers two rapid strip drops to their respective groups",
  tabsOf(strips()[0]).includes("DROP1") && tabsOf(strips()[1]).includes("DROP2"));
const fakeSideTerm = document.createElement("div"); fakeSideTerm.className = "side-term";
const fakeSideChild = document.createElement("div"); fakeSideTerm.appendChild(fakeSideChild);
dom.winFire("drop", { target: fakeSideChild, dataTransfer: { files: [{ name: "SIDE.txt" }] } });
dock.overTabDrop(100, 20);
doc("SIDE"); await tick();
ok("a drop targeting .side-term is ignored by the strip drop queue", !tabsOf(strips()[0]).includes("SIDE"));

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} tab group checks passed`);
process.exit();
