// IT — where an agent's preview opens (tab groups, step 2). The matrix: placement setting × --split × one or two
// groups × wide or narrow pane × live or replayed. An agent's only possible layout effect is a second group for the
// document it just sent, from one group, when asked and when the pane fits two; it never takes focus, and a replay
// never creates a group.
import { installFakeDom } from "./fakedom.mjs";
const dom = installFakeDom();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "rp");
const paneTabs = mk("div", "pane-tabs"), paneBody = mk("div", "pane-body");
const termPanel = mk("div", "term-panel", paneBody), termEl = mk("div", "term", termPanel);
const WIDE = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
const NARROW = { ...WIDE, right: 500, width: 500 };
paneBody._rect = WIDE;
globalThis.location = { href: "http://localhost/", host: "localhost" };
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0" });
globalThis.fetch = async (url) => ({ ok: true, text: async () => "Body of " + url, json: async () => ({}) });
const resizeCallbacks = [];
globalThis.ResizeObserver = class { constructor(fn) { resizeCallbacks.push(fn); } observe() {} };

const { store } = await import("../public/js/store.js");
const { initContentDock, presentInDock } = await import("../public/js/ui/content-dock.js");
const { setPreviewPlacement, previewPlacement, placementSettingRow } = await import("../public/js/fork-groups.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const resize = (rect) => { paneBody._rect = rect; resizeCallbacks.forEach((fn) => fn()); };

const strips = () => paneBody._childList.filter((n) => n._cls.has("cd-group-strip"));
const tabsOf = (strip) => strip._childList.filter((n) => n._cls.has("cd-tab")).map((t) => (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId));
const layout = () => (strips().length ? strips().map((s) => tabsOf(s).join(",")).join(" | ") : tabsOf(paneTabs).join(","));
const focusedIndex = () => strips().findIndex((s) => s._cls.has("focused"));
const tabEl = (id) => document.querySelectorAll(".cd-tab").find((t) => t.dataset.itemId === id);

store.applyEvent({ type: "session.created", sessionId: "BASE", provider: "shell", cwd: "/tmp", live: true, pid: 1 });
store.select("BASE"); initContentDock();

let n = 0;
async function scenario({ mode, split, groups, narrow, replay }) {
  const sid = "S" + ++n;
  store.applyEvent({ type: "session.created", sessionId: sid, provider: "shell", cwd: "/tmp", live: true, pid: 10 + n });
  store.select(sid); resize(WIDE); await tick();
  const user = (id) => presentInDock({ sessionId: sid, contentId: id, kind: "text", name: id + ".txt", url: "/content/" + id });
  const move = (id, label) => {
    (id === "T" ? document.querySelector(".cd-tab-term") : tabEl(id))._fire("contextmenu", { clientX: 1, clientY: 1 });
    document.querySelectorAll(".menu-item").find((m) => m.textContent === label)._fire("click");
  };
  if (groups === "T|X") { user("X"); await tick(); move("X", "Move to new group"); }
  if (groups === "X|T") { user("X"); await tick(); move("T", "Move to new group"); }
  if (groups === "T|X|Y") { user("X"); user("Y"); await tick(); move("Y", "Move to new group"); move("X", "Move to new group"); }
  if (groups !== 1) { document.querySelector(".cd-tab-term")._fire("click"); await tick(); }
  document.activeElement = termEl;                // the user is typing in the terminal
  if (narrow) resize(NARROW);
  setPreviewPlacement(mode);
  presentInDock({ sessionId: sid, contentId: "D", kind: "text", name: "d.txt", url: "/content/D", reportErrors: true, ...(split !== undefined && { split }), ...(replay && { replay: true }) });
  await tick();
  const termStrip = strips().findIndex((strip) => tabsOf(strip).includes("T"));
  const focusStayed = narrow || ((termStrip < 0 || focusedIndex() === termStrip) && document.activeElement === termEl);
  resize(WIDE);                                   // narrow merges for display only: widen to read the real groups
  store.select("BASE"); store.select(sid); await tick();
  return { layout: layout(), focusStayed };
}
function expected({ mode, split, groups, narrow, replay }) {
  const tab = mode === "tab" && !replay;          // "tab" covers the terminal in its own group
  if (groups === "T|X") return tab ? "T,D | X" : "T | X,D";
  if (groups === "X|T") return tab ? "X | T,D" : "X,D | T";
  if (groups === "T|X|Y") return tab ? "T,D | X | Y" : "T | X,D | Y";
  const asked = !replay && mode !== "tab" && (mode === "beside" || split === true);
  return asked && !narrow ? "T | D" : "T,D";
}

for (const mode of ["agent", "beside", "tab"]) for (const split of [undefined, true]) for (const groups of [1, "T|X", "X|T", "T|X|Y"])
  for (const narrow of [false, true]) for (const replay of [false, true]) {
    const c = { mode, split, groups, narrow, replay };
    const got = await scenario(c);
    const want = expected(c);
    ok(`${mode} ${split ? "--split" : "plain"} ${groups === 1 ? "one group" : groups} ${narrow ? "narrow" : "wide"} ${replay ? "replay" : "live"} → ${want}${got.layout === want ? "" : " (got " + got.layout + ")"}`, got.layout === want);
    if (!narrow) ok(`  … and focus and keyboard stay on the terminal`, got.focusStayed);
  }

// ── --split on a preview that already covers the terminal (the show replaces it by name) ──
for (const [mode, narrow, want] of [["agent", false, "T | D2"], ["beside", false, "T | D2"], ["tab", false, "T,D2"], ["agent", true, "T,D2"]]) {
  const sid = "R" + ++n;
  store.applyEvent({ type: "session.created", sessionId: sid, provider: "shell", cwd: "/tmp", live: true, pid: 200 + n });
  store.select(sid); resize(WIDE); setPreviewPlacement("agent"); await tick();
  presentInDock({ sessionId: sid, contentId: "D", kind: "text", name: "d.txt", url: "/content/D", reportErrors: true }); await tick();
  const covered = layout() === "T,D" && termPanel.hidden;
  document.activeElement = termEl;
  setPreviewPlacement(mode); if (narrow) resize(NARROW);
  presentInDock({ sessionId: sid, contentId: "D2", replaces: "D", kind: "text", name: "d.txt", url: "/content/D2", reportErrors: true, split: true }); await tick();
  const shownTerm = !termPanel.hidden, focus = focusedIndex();
  resize(WIDE); store.select("BASE"); store.select(sid); await tick();
  ok(`${mode}${narrow ? " narrow" : ""}: a covering preview re-shown with --split → ${want}`, covered && layout() === want);
  if (want === "T | D2") ok("  … the terminal is back in front in its group and keeps focus", shownTerm && focus === 0 && document.activeElement === termEl);
}
setPreviewPlacement("agent");
const rr = "RR"; store.applyEvent({ type: "session.created", sessionId: rr, provider: "shell", cwd: "/tmp", live: true, pid: 300 });
store.select(rr); await tick();
presentInDock({ sessionId: rr, contentId: "D", kind: "text", name: "d.txt", url: "/content/D", reportErrors: true }); await tick();
presentInDock({ sessionId: rr, contentId: "D2", replaces: "D", kind: "text", name: "d.txt", url: "/content/D2", reportErrors: true, split: true, replay: true }); await tick();
ok("a replayed replacement never splits", layout() === "T,D2");

// ── odd values ──
setPreviewPlacement("agent");
let r = await (async () => {
  const sid = "ODD"; store.applyEvent({ type: "session.created", sessionId: sid, provider: "shell", cwd: "/tmp", live: true, pid: 99 });
  store.select(sid); resize(WIDE); await tick();
  presentInDock({ sessionId: sid, contentId: "D", kind: "text", name: "d.txt", url: "/content/D", reportErrors: true, split: "true" }); await tick();
  return layout();
})();
ok("a non-boolean split is ignored", r === "T,D");
const sid2 = "USER"; store.applyEvent({ type: "session.created", sessionId: sid2, provider: "shell", cwd: "/tmp", live: true, pid: 98 });
store.select(sid2); await tick();
presentInDock({ sessionId: sid2, contentId: "U", kind: "text", name: "u.txt", url: "/content/U", split: true }); await tick();
ok("a show typed in a side shell (published as the user's) still honours --split", layout() === "T | U");
const user2 = "USER2"; store.applyEvent({ type: "session.created", sessionId: user2, provider: "shell", cwd: "/tmp", live: true, pid: 96 });
store.select(user2); await tick();
setPreviewPlacement("beside");
presentInDock({ sessionId: user2, contentId: "U2", kind: "text", name: "u2.txt", url: "/content/U2" }); await tick();
ok("the beside setting does not split user-opened previews", layout() === "T,U2");
setPreviewPlacement("tab");
presentInDock({ sessionId: user2, contentId: "U3", kind: "text", name: "u3.txt", url: "/content/U3", split: true }); await tick();
ok("and the tab setting refuses --split from a side shell too", layout() === "T,U2,U3");

// ── the setting ──
setPreviewPlacement("agent");
ok("the setting defaults to agent and is stored only when changed", previewPlacement() === "agent" && localStorage.getItem("clideck.previewPlacement") === null);
ok("an unknown value is refused", setPreviewPlacement("left") === false && previewPlacement() === "agent");
const row = placementSettingRow(), select = row.querySelector("select");
ok("the Settings row offers the three placements", select.children.length === 3 && select.value === "agent");
select.value = "tab"; select._fire("change");
ok("changing it saves this browser's choice", previewPlacement() === "tab" && localStorage.getItem("clideck.previewPlacement") === "tab");
setPreviewPlacement("agent");

// ── a split in a background window starts frame tracking ──
document.hasFocus = () => false;
const sid3 = "BG"; store.applyEvent({ type: "session.created", sessionId: sid3, provider: "shell", cwd: "/tmp", live: true, pid: 97 });
store.select(sid3); resize(WIDE); await tick();
document.activeElement = termEl;
presentInDock({ sessionId: sid3, contentId: "H", kind: "html", name: "h.html", url: "/content/H", reportErrors: true, split: true }); await tick();
ok("a --split in a background window opens beside the terminal without focus", layout() === "T | H" && focusedIndex() === 0);
document.activeElement = paneBody.querySelectorAll("iframe").find((f) => f._cls.has("ct-frame"));
await new Promise((resolve) => setTimeout(resolve, 400));
ok("with no blur event at all, the focused frame's group is tracked", focusedIndex() === 1);
dom.winFire("focus");

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} placement checks passed`);
process.exit();
