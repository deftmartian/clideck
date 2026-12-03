// IT — dragging tabs between groups (fork-groups.js cross-group drag, tab-drag.js `escape`). A document tab that
// leaves its strip by more than 24px is handed over; the Terminal tab starts its own. A drop on a strip inserts at
// a position, on a body moves to that group, on a body's outer quarter makes a new group; it changes only the
// model (one moveTab), so no tab body is ever re-parented. Off on phones, narrow panes and touch.
import { installFakeDom } from "./fakedom.mjs";
const dom = installFakeDom();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "rp");
const paneTabs = mk("div", "pane-tabs"), paneBody = mk("div", "pane-body");
const termPanel = mk("div", "term-panel", paneBody); mk("div", "term", termPanel);
const W = 1200, H = 800;
paneBody._rect = { left: 0, top: 40, right: W, bottom: H, width: W, height: H - 40 };   // one group: the strip sits above
paneTabs._rect = { left: 0, top: 0, right: W, bottom: 40, width: W, height: 40 };
globalThis.location = { href: "http://localhost/", host: "localhost" };
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0" });
globalThis.fetch = async (url) => ({ ok: true, text: async () => "Body of " + url, json: async () => ({}) });
const resizeCallbacks = [];
globalThis.ResizeObserver = class { constructor(fn) { resizeCallbacks.push(fn); } observe() {} disconnect() {} };

const { store } = await import("../public/js/store.js");
const { initContentDock, presentInDock } = await import("../public/js/ui/content-dock.js");
const { __crossDragForTest, __flushGroupsForTest } = await import("../public/js/fork-groups.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const strips = () => paneBody._childList.filter((n) => n._cls.has("cd-group-strip"));
const name = (t) => (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId);
const tabsOf = (strip) => strip._childList.filter((n) => n._cls.has("cd-tab")).map(name);
const layout = () => (strips().length ? strips().map((s) => tabsOf(s).join(",")).join(" | ") : tabsOf(paneTabs).join(","));
const bodies = () => paneBody._childList.filter((n) => n !== termPanel && !n._cls.has("cd-group-strip") && !n._cls.has("cd-group-divider") && !n._cls.has("cd-group-drop"));
// Lay the strips out as a browser would: equal columns, tabs 100px wide from each strip's left.
function geometry() {
  const list = strips().length ? strips() : [paneTabs];
  const width = W / list.length;
  list.forEach((strip, d) => {
    const left = d * width;
    if (strip !== paneTabs) strip._rect = { left, right: left + width, top: 0, bottom: 40, width, height: 40 };
    strip.scrollLeft = 0;
    strip._childList.filter((n) => n._cls.has("cd-tab")).forEach((tab, i) => {
      tab.offsetLeft = i * 100;
      tab._rect = { left: left + i * 100, right: left + i * 100 + 100, top: strip._rect.top, bottom: strip._rect.bottom, width: 100, height: 40 };
    });
  });
}
const tabEl = (id) => { geometry(); return document.querySelectorAll(".cd-tab").find((t) => name(t) === id); };
const stripOf = (tab) => tab.parentNode;
const ev = (o) => ({ button: 0, pointerId: 7, pointerType: "mouse", preventDefault() {}, stopPropagation() {}, ...o });
// Drag a document tab: press, slide to start tab-drag, leave the strip, then move and release on the captured tab.
function dragDoc(id, x, y, { release = true } = {}) {
  const tab = tabEl(id), strip = stripOf(tab), r = tab._rect;
  strip._fire("pointerdown", ev({ target: tab, clientX: r.left + 10, clientY: 20 }));
  strip._fire("pointermove", ev({ target: tab, clientX: r.left + 20, clientY: 20 }));
  // Leave the strip first (downwards, well past 24px), as a hand moving to another group does.
  if (Math.abs(y - 20) <= 24 || (x >= strip._rect.left - 24 && x <= strip._rect.right + 24)) strip._fire("pointermove", ev({ target: tab, clientX: r.left + 20, clientY: y > 64 ? y : 200 }));
  strip._fire("pointermove", ev({ target: tab, clientX: x, clientY: y }));
  tab._fire("pointermove", ev({ target: tab, clientX: x, clientY: y }));
  if (release) tab._fire("pointerup", ev({ target: tab, clientX: x, clientY: y }));
  return tab;
}
function dragTerminal(x, y) {
  const tab = tabEl("T"), strip = stripOf(tab), r = tab._rect;
  strip._fire("pointerdown", ev({ target: tab, clientX: r.left + 10, clientY: 20 }));
  dom.winFire("pointermove", ev({ clientX: r.left + 30, clientY: 20 }));
  tab._fire("pointermove", ev({ target: tab, clientX: x, clientY: y }));
  tab._fire("pointerup", ev({ target: tab, clientX: x, clientY: y }));
}
const choose = (id, label) => { tabEl(id)._fire("contextmenu", { clientX: 1, clientY: 1 }); document.querySelectorAll(".menu-item").find((m) => m.textContent === label)._fire("click"); };

store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.select("S"); initContentDock();
for (const id of ["A", "B", "C", "D"]) presentInDock({ sessionId: "S", contentId: id, kind: "text", name: id, url: "/content/" + id });
await tick();
for (const id of ["A", "B", "C", "D"]) { tabEl(id)._fire("click"); await tick(); }
const nodes = bodies();
ok("setup: one group, four documents", layout() === "T,A,B,C,D" && nodes.length === 4);

// ── the hand-off ──
let tab = tabEl("D");
paneTabs._fire("pointerdown", ev({ target: tab, clientX: 310, clientY: 20 }));
paneTabs._fire("pointermove", ev({ target: tab, clientX: 320, clientY: 20 }));
paneTabs._fire("pointermove", ev({ target: tab, clientX: 330, clientY: 40 + 6 }));
ok("a tab 6px below its strip is still tab-drag's own", __crossDragForTest() === null);
paneTabs._fire("pointerup", ev({ target: tab, clientX: 330, clientY: 46 })); await tick();
// A press dragged straight down starts the drag too (no sideways movement needed).
tab = tabEl("B");
paneTabs._fire("pointerdown", ev({ target: tab, clientX: 150, clientY: 20 }));
paneTabs._fire("pointermove", ev({ target: tab, clientX: 150, clientY: 30 }));
paneTabs._fire("pointermove", ev({ target: tab, clientX: 150, clientY: 300 }));
ok("a tab pulled straight down is handed to the groups", __crossDragForTest()?.id === "B" && __crossDragForTest().target.kind === "edge");
tab._fire("pointercancel", ev({ target: tab })); await tick();
// A sloppy reorder that ends just under the strip never splits.
tab = dragDoc("B", 320, 40 + 12, { release: false });
ok("just under its own strip the target is the strip (a reorder), not a split", __crossDragForTest()?.target?.kind === "strip");
tab._fire("pointerup", ev({ target: tab, clientX: 320, clientY: 52 })); await tick();
ok("so a release there keeps one group", layout() === "T,A,B,C,D");
// One group: the two halves of the tab's own body split it, left or right.
dragDoc("A", 300, 400); await tick();
ok("one group: dropped on the left half of its own body, a new group on the left", layout() === "A | T,B,C,D");
choose("A", "Merge all groups"); await tick();
tab = dragDoc("D", 620, 400, { release: false });
ok("one group: the right half (just past the middle) offers a new group on the right", __crossDragForTest()?.target?.kind === "edge" && __crossDragForTest().target.newAt === 1);
tab._fire("pointercancel", ev({ target: tab })); await tick();
ok("(cancelled: still one group)", layout() === "T,A,B,C,D");
tab = dragDoc("D", 1150, 400, { release: false });
ok("onto the body below, the drag is handed to the groups", __crossDragForTest()?.id === "D");
ok("its right quarter of the body offers a new group on that side", __crossDragForTest().target.kind === "edge" && __crossDragForTest().target.newAt === 1);
ok("the drop target is shown, and previews stop taking the pointer", paneBody._cls.has("cd-tab-dragging") && paneBody._childList.some((n) => n._cls.has("cd-group-drop") && !n.hidden));
tab._fire("pointerup", ev({ target: tab, clientX: 1150, clientY: 400 })); await tick();
ok("dropping on the right edge makes a new group there", layout() === "T,A,B,C | D");
ok("the overlay and drag state are gone", !paneBody._cls.has("cd-tab-dragging") && !paneBody._childList.some((n) => n._cls.has("cd-group-drop")) && __crossDragForTest() === null);
ok("no body changed its parent", nodes.every((n) => n.parentNode === paneBody) && termPanel.parentNode === paneBody);

// ── strips: first, middle, end ──
dragDoc("C", 600 + 5, 20); await tick();
ok("onto the other strip's first half of its first tab: inserted first", layout() === "T,A,B | C,D");
dragDoc("A", 600 + 140, 20); await tick();
ok("between two tabs: inserted in the middle", layout() === "T,B | C,A,D");
dragDoc("B", 1150, 20); await tick();
ok("past the last tab: inserted last", layout() === "T | C,A,D,B");
// Back across and within the source strip.
dragDoc("B", 600 + 40, 20); await tick();
ok("dragging within the same strip by way of the groups reorders it", layout() === "T | B,C,A,D");

// ── bodies ──
dragDoc("A", 300, 400); await tick();
ok("onto the middle of another group's body: moved there, last", layout() === "T,A | B,C,D");
tab = dragDoc("C", 850, 400, { release: false });
ok("over its own body's left half: a new group on that side", __crossDragForTest().target.kind === "edge" && __crossDragForTest().target.newAt === 1);
tab._fire("pointermove", ev({ target: tab, clientX: 1000, clientY: 400 }));
ok("over its right half: a new group on the right", __crossDragForTest().target.newAt === 2);
tab._fire("pointercancel", ev({ target: tab })); await tick();
ok("(cancelled: unchanged)", layout() === "T,A | B,C,D");
dragDoc("C", 15, 400); await tick();
ok("onto the left edge of the first body: a new first group", layout() === "C | T,A | B,D");
ok("the new group takes its width from the column it was dropped on", paneBody.style.gridTemplateColumns === "minmax(0,0.25fr) 5px minmax(0,0.25fr) 5px minmax(0,0.5fr)");

// ── three groups: no more edges; a one-tab source has none either ──
tab = dragDoc("D", 1190, 400, { release: false });
ok("at three groups an outer edge is just that body", __crossDragForTest().target.kind === "body");
tab._fire("pointerup", ev({ target: tab, clientX: 1190, clientY: 400 })); await tick();
ok("so the drop moves to it (its own group: nothing)", layout() === "C | T,A | B,D");
dragDoc("C", 600, 400); await tick();
ok("the last tab leaving a group collapses it", layout() === "T,A,C | B,D");
const twoGroups = layout();
tab = dragDoc("A", 1190, 400, { release: false });
ok("edges come back below three groups", __crossDragForTest().target.kind === "edge");
tab._fire("pointercancel", ev({ target: tab })); await tick();
ok("pointercancel drops nothing", layout() === twoGroups);

// ── the Terminal tab ──
dragTerminal(900, 400); await tick();
ok("the Terminal tab drags to another group (first in its strip)", layout().split(" | ")[1].startsWith("T,"));
const beforeTerm = layout();
dragTerminal(15, 400); await tick();
ok("and to a new group on an edge when its group has another tab", layout() !== beforeTerm && layout().startsWith("T | "));

// ── cancel ──
const steady = layout();
const anyDoc = steady.split(" | ").flatMap((g) => g.split(",")).find((t) => t !== "T");
tab = dragDoc(anyDoc, 900, 400, { release: false });
dom.winFire("keydown", { key: "Escape", stopPropagation() {} });
tab._fire("pointerup", ev({ target: tab, clientX: 900, clientY: 400 })); await tick();
ok("Escape cancels the drag", layout() === steady && __crossDragForTest() === null && !paneBody._cls.has("cd-tab-dragging"));
tab = dragDoc(anyDoc, 900, 400, { release: false });
presentInDock({ sessionId: "S", contentId: "E", kind: "text", name: "E", url: "/content/E" }); await tick();
ok("a render under the drag (the tab left the DOM) cancels it, with no further pointer event", __crossDragForTest() === null && !paneBody._cls.has("cd-tab-dragging") && !paneBody._childList.some((n) => n._cls.has("cd-group-drop")));
tab = dragDoc("E", 1190, 400, { release: false });
ok("and a new drag starts afterwards", __crossDragForTest()?.id === "E");
tab._fire("pointercancel", ev({ target: tab })); await tick();
tab = dragDoc("E", 900, 400, { release: false });
dom.winFire("blur", {});
ok("losing the window ends a drag", __crossDragForTest() === null && !paneBody._cls.has("cd-tab-dragging"));
tab._fire("pointerup", ev({ target: tab })); await tick();

// ── persistence ──
__flushGroupsForTest();
const saved = JSON.parse(localStorage.getItem("clideck.groups.v1:S"));
ok("the saved layout holds the dragged order", saved.groups.map((g) => g.tabs.map((k) => (k === "terminal" ? "T" : k)).join(",")).join(" | ") === layout());

// ── off: touch, narrow, phone ──
const fixed = layout();
const touchTab = tabEl(anyDoc), touchStrip = stripOf(touchTab);
touchStrip._fire("pointerdown", ev({ target: touchTab, pointerType: "touch", clientX: touchTab._rect.left + 10, clientY: 20 }));
touchStrip._fire("pointermove", ev({ target: touchTab, pointerType: "touch", clientX: touchTab._rect.left + 20, clientY: 20 }));
touchStrip._fire("pointermove", ev({ target: touchTab, pointerType: "touch", clientX: 900, clientY: 400 }));
ok("touch never hands a tab to another group", __crossDragForTest() === null);
touchStrip._fire("pointerup", ev({ target: touchTab, pointerType: "touch", clientX: 900, clientY: 400 })); await tick();
paneBody._rect = { ...paneBody._rect, right: 500, width: 500 }; resizeCallbacks.forEach((fn) => fn()); await tick();
tab = dragDoc(anyDoc, 450, 400, { release: false });
ok("a narrow pane (groups merged) offers no cross-group drag", __crossDragForTest() === null);
tab._fire("pointerup", ev({ target: tab, clientX: 450, clientY: 400 })); await tick();
paneBody._rect = { ...paneBody._rect, right: W, width: W }; resizeCallbacks.forEach((fn) => fn());
document.body.classList.add("mobile-ui"); resizeCallbacks.forEach((fn) => fn()); await tick();
tab = dragDoc(anyDoc, 900, 400, { release: false });
ok("nor does the phone layout", __crossDragForTest() === null);
tab._fire("pointerup", ev({ target: tab, clientX: 900, clientY: 400 })); await tick();
document.body.classList.remove("mobile-ui"); resizeCallbacks.forEach((fn) => fn()); await tick();
const membership = (text) => text.split(" | ").map((g) => g.split(",").sort().join(",")).join(" | ");
ok("and no tab changed group while it was off (in-strip reorder works as before)", membership(layout()) === membership(fixed));

// ── U1, U2, U3, U4, B1, B2 assertions ──
// Ensure we have 2 groups with multiple docs to test markers
const termTab = tabEl("T"), termStrip = stripOf(termTab);
const otherStrip = strips().find((s) => s !== termStrip);
// U1: dragging Terminal over its own strip returns null target; over another strip targets index 0 (.cd-drop-before)
termStrip._fire("pointerdown", ev({ target: termTab, clientX: termTab._rect.left + 10, clientY: 20 }));
dom.winFire("pointermove", ev({ clientX: termTab._rect.left + 30, clientY: 20 }));
ok("U3: cross-drag adds cd-tab-moving on dragged tab and cd-tab-dragging on document.body",
  termTab._cls.has("cd-tab-moving") && document.body._cls.has("cd-tab-dragging"));
termTab._fire("pointermove", ev({ target: termTab, clientX: termStrip._rect.left + 50, clientY: 20 }));
ok("U1: dragging Terminal over its own strip yields null target (no marker)", __crossDragForTest()?.target === null);
termTab._fire("pointermove", ev({ target: termTab, clientX: otherStrip._rect.left + 250, clientY: 20 }));
const otherFirstDoc = otherStrip.querySelector(".cd-tab[data-item-id]");
ok("U1: dragging Terminal over another strip targets index 0 (first doc tab)",
  __crossDragForTest()?.target?.kind === "strip" && otherFirstDoc._cls.has("cd-drop-before"));
termTab._fire("pointercancel", ev({ target: termTab })); await tick();
ok("U3: ending drag cleans up cd-tab-moving and body.cd-tab-dragging",
  !termTab._cls.has("cd-tab-moving") && !document.body._cls.has("cd-tab-dragging"));

// U2: dragging past the last tab paints cd-drop-after on the last .cd-tab (never cd-drop-end on .cd-tabs)
const otherDoc = otherStrip.querySelector(".cd-tab[data-item-id]")?.dataset.itemId;
const movedTab = dragDoc(otherDoc, termStrip._rect.right - 5, 20, { release: false });
const lastTermStripTab = [...termStrip.querySelectorAll(".cd-tab")].at(-1);
ok("U2: dropping past last tab paints cd-drop-after on last tab, not cd-drop-end on strip",
  lastTermStripTab._cls.has("cd-drop-after") && !termStrip._cls.has("cd-drop-end"));
movedTab._fire("pointercancel", ev({ target: movedTab })); await tick();

// U4: strip drop marker suppressed when before === xd.id or immediate next sibling
const multiStrip = strips().find((s) => s.querySelectorAll(".cd-tab[data-item-id]").length >= 2);
if (multiStrip) {
  const docsInMulti = [...multiStrip.querySelectorAll(".cd-tab[data-item-id]")];
  const firstId = docsInMulti[0].dataset.itemId;
  const selfDrag = dragDoc(firstId, docsInMulti[0]._rect.left + 10, 20, { release: false });
  ok("U4: drop marker suppressed when target is before === xd.id",
    __crossDragForTest()?.target?.noop === true && !docsInMulti[0]._cls.has("cd-drop-before"));
  selfDrag._fire("pointermove", ev({ target: selfDrag, clientX: docsInMulti[1]._rect.left + 10, clientY: 20 }));
  ok("U4: drop marker suppressed when target is immediate next sibling",
    __crossDragForTest()?.target?.noop === true && !docsInMulti[1]._cls.has("cd-drop-before"));
  selfDrag._fire("pointercancel", ev({ target: selfDrag })); await tick();

  // U4 in tab-drag.js: horizontal reorder keeps 24px downward forgiveness (14px below strip does NOT escape)
  const hTab = tabEl(firstId), hStrip = stripOf(hTab), hr = hTab._rect;
  hStrip._fire("pointerdown", ev({ target: hTab, clientX: hr.left + 10, clientY: 20 }));
  hStrip._fire("pointermove", ev({ target: hTab, clientX: hr.left + 40, clientY: 20 }));
  hStrip._fire("pointermove", ev({ target: hTab, clientX: hr.left + 50, clientY: 40 + 14 }));
  ok("U4: horizontal reorder keeps 24px downward forgiveness without escaping at 14px", __crossDragForTest() === null);
  hStrip._fire("pointercancel", ev({ target: hTab })); await tick();

  // B1: buttons === 0 before active cancels pending drag cleanly
  const b1Tab = tabEl(firstId), b1Strip = stripOf(b1Tab), b1r = b1Tab._rect;
  b1Strip._fire("pointerdown", ev({ target: b1Tab, clientX: b1r.left + 10, clientY: 20 }));
  dom.winFire("pointermove", ev({ target: b1Tab, buttons: 0, clientX: b1r.left + 50, clientY: 20 }));
  ok("B1: buttons===0 before active clears pending tab-drag without starting", !b1Strip._cls.has("tab-dragging"));

  // S2: vertical touch movement on a tab does NOT start tab-drag
  const tTab = tabEl(firstId), tStrip = stripOf(tTab), tr = tTab._rect;
  tStrip._fire("pointerdown", ev({ target: tTab, pointerType: "touch", clientX: tr.left + 10, clientY: 20 }));
  dom.winFire("pointermove", ev({ target: tTab, pointerType: "touch", clientX: tr.left + 10, clientY: 36 }));
  ok("S2: vertical touch movement does not start tab-drag", !tStrip._cls.has("tab-dragging") && __crossDragForTest() === null);
  dom.winFire("pointerup", ev({ target: tTab, pointerType: "touch", clientX: tr.left + 10, clientY: 36 }));
}

// B2: detached Terminal tab cancels pending drag cleanly
const detachedTerm = tabEl("T"), dtStrip = stripOf(detachedTerm), dtr = detachedTerm._rect;
dtStrip._fire("pointerdown", ev({ target: detachedTerm, clientX: dtr.left + 10, clientY: 20 }));
detachedTerm.remove();
dom.winFire("pointermove", ev({ clientX: dtr.left + 40, clientY: 20 }));
ok("B2: detached Terminal tab cannot start a cross-group drag", __crossDragForTest() === null);

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} tab drag checks passed`);
process.exit();
