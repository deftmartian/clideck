// IT — side shells in the browser (fork-side-terminal.js). A side shell's engine events never reach the store
// (no sidebar row, never selectable); it lives as a tab in its agent session's pane, beside the terminal when there
// is room; a visible tab holds a transport side slot and a hidden one gives it back; its keys go to the shell only
// and stop at its host, so nothing of the agent terminal (drafts, hotkeys) sees them; closing asks first while it
// is busy. Files reopens into its saved group on load.
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
const dom = installFakeDom();
const ws = installFakeWs();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "rp");
const thActions = document.createElement("div"); thActions.className = "th-actions"; document.body.appendChild(thActions);
mk("div", "main").className = "main";
mk("button", "th-history", thActions);
const paneTabs = mk("div", "pane-tabs"), paneBody = mk("div", "pane-body");
const termPanel = mk("div", "term-panel", paneBody); mk("div", "term", termPanel);
const WIDE = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
paneBody._rect = WIDE;
globalThis.location = { href: "http://localhost/", host: "localhost" };
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0" });
globalThis.fetch = async (url) => ({ ok: true, text: async () => "Body of " + url, json: async () => ({}) });
const resizeCallbacks = [];
globalThis.ResizeObserver = class { constructor(fn) { resizeCallbacks.push(fn); } observe() {} disconnect() {} };
const terms = [];
class FakeTerminal {
  constructor(options) { this.options = options; this.cols = options.cols; this.rows = options.rows; this.written = []; terms.push(this); this.unicode = {}; }
  loadAddon(a) { try { a.activate?.({ onWriteParsed() { return { dispose() {} }; }, onResize() { return { dispose() {} }; }, buffer: { active: { length: 0 } }, options: {}, element: this.host }); } catch {} }
  input(data) { this.inputs = [...(this.inputs || []), data]; } clearSelection() { this.selection = ''; } hasSelection() { return !!this.selection; } getSelection() { return this.selection || ''; }
  open(host) { this.host = this.element = host; this.textarea = document.createElement("textarea"); host.appendChild(this.textarea); }
  attachCustomKeyEventHandler(fn) { this.keyHandler = fn; } onData(fn) { this.dataHandler = fn; }
  write(data, done) { this.written.push(data); done?.(); } resize(cols, rows) { this.cols = cols; this.rows = rows; }
  focus() { document.activeElement = this.textarea; } dispose() { this.disposed = true; }
}
window.Terminal = FakeTerminal;
let confirmAnswer = true;
window.confirm = () => confirmAnswer;

const { store } = await import("../public/js/store.js");
const { connectWs } = await import("../public/js/ws.js");
const dock = await import("../public/js/ui/content-dock.js");
const { initContentDock, presentInDock } = dock;
const { configureTerminalStream, resumeTerminal } = await import("../public/js/terminal-stream.js");
const side = await import("../public/js/fork-side-terminal.js");
const hotkeys = await import("../public/js/ui/hotkeys.js");
const { initFilesDock } = await import("../public/js/fork-files-dock.js");
const { resolveActions, runAction } = await import("../public/js/ui/action-registry.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const strips = () => paneBody._childList.filter((n) => n._cls.has("cd-group-strip"));
const name = (t) => (t._cls.has("cd-tab-term") ? "T" : (t.dataset.itemId || "").replace("workspace:$core/", ""));
const tabsOf = (strip) => strip._childList.filter((n) => n._cls.has("cd-tab")).map(name);
const layout = () => (strips().length ? strips().map((s) => tabsOf(s).join(",")).join(" | ") : tabsOf(paneTabs).join(","));
const onOf = (strip) => { const t = strip._childList.find((n) => n._cls.has("cd-tab") && n._cls.has("on")); return t ? name(t) : null; };
const focusedIndex = () => strips().findIndex((s) => s._cls.has("focused"));
const tabEl = (id) => document.querySelectorAll(".cd-tab").find((t) => name(t) === id);
const menuFor = (id) => { tabEl(id)._fire("contextmenu", { clientX: 1, clientY: 1 }); return [...document.querySelectorAll(".menu-item")]; };
const shellCreates = () => ws.sent.filter((m) => m.type === "session.create" && m.sideOf);
const slotMessages = (type) => ws.sent.filter((m) => m.type === type && m.slot);
const headerBtn = () => document.getElementById("th-side-shell");
const menuAction = async (id) => (await resolveActions("session.menu", { session: { id, live: true } })).find((a) => a.id === "open-side-shell");
const created = (id, extra = {}) => side.interceptSideShell({ type: "session.created", sessionId: id, sideOf: "P", name: "Shell " + id.slice(-1), live: true, provider: "shell", ...extra });

connectWs(); await tick();
store.applyEvent({ type: "session.created", sessionId: "P", provider: "claude-code", name: "Agent", cwd: "/tmp", live: true, pid: 1 });
store.select("P");
const mainTerm = { cols: 80, rows: 24, write: (_d, cb) => cb?.() };
configureTerminalStream({ store, term: mainTerm, send: (m) => ws.sent.push(m) });
initContentDock(); initFilesDock(); side.initSideShells();
await tick();

// ── without the engine's slots, nothing is offered ──
resumeTerminal({ type: "sessions.inventory", ids: ["P"] });
dom.winFire("keydown", { ctrlKey: true, altKey: true, code: "Backquote", stopPropagation() {} });
presentInDock({ sessionId: "P", contentId: "DOC", kind: "text", name: "doc.txt", url: "/content/DOC" }); await tick();
ok("an engine without slots offers no side shell (shortcut or menu)", shellCreates().length === 0 && !menuFor("T").some((m) => m.textContent === "Open a side shell"));
ok("nor a header button or a session-menu row", headerBtn()?.parentNode === thActions && headerBtn().hidden === true && !(await menuAction("P")));
ok("the side shell button sits right after the Files dock button", headerBtn().previousSibling?.id === "th-files-dock");

// ── open one with the shortcut ──
resumeTerminal({ type: "sessions.inventory", ids: ["P"], features: ["slots"] });
document.querySelector(".cd-tab-term")._fire("click"); await tick();
ok("with slots the header button shows, enabled, naming its shortcut", headerBtn().hidden === false && headerBtn().getAttribute("aria-disabled") === "false" && headerBtn().title.includes("Ctrl+Alt+`"));
ok("and the session menu offers a side shell", !!(await menuAction("P")));
dom.winFire("keydown", { ctrlKey: true, altKey: true, code: "Backquote", stopPropagation() {} });
ok("Ctrl+Alt+` asks the engine for a side shell of the selected session", shellCreates().length === 1 && shellCreates()[0].sideOf === "P" && shellCreates()[0].provider === "shell");
ok("its session.created is taken before the store", created("SH1") === true && !store.sessions.has("SH1"));
await tick();
ok("the side shell opens in a new group beside the terminal", layout() === "T,DOC | shell:SH1");
ok("and takes focus there", focusedIndex() === 1 && onOf(strips()[1]) === "shell:SH1");
let sub = slotMessages("session.subscribe").at(-1);
ok("its visible body holds a side slot for its own session", sub && sub.id === "SH1" && sub.slot === "side1");
ok("its own xterm exists and has the keyboard", terms.length === 1 && document.activeElement === terms[0].textarea);
ok("no other event of the shell reaches the store either", side.interceptSideShell({ type: "status", sessionId: "SH1", state: "working" }) === true && !store.sessions.has("SH1"));

// ── keyboard routing and no leakage ──
ws.sent.length = 0;
terms[0].dataHandler("ls\r");
ok("typing in the side shell goes to the shell's session only", ws.sent.length === 1 && ws.sent[0].type === "input" && ws.sent[0].sessionId === "SH1" && ws.sent[0].data === "ls\r");
terms[0].dataHandler("\x1b[I");
ok("focus reports never become input", ws.sent.length === 1);
let leaked = 0;
document.body.addEventListener("keydown", () => { leaked++; });
const shellNode = paneBody._childList.find((n) => n._cls.has("side-term"));
bubbleFire(terms[0].textarea, "keydown", { key: "a", code: "KeyA" });
bubbleFire(terms[0].textarea, "keydown", { key: "F8", code: "F8" });
ok("keys stop at the side shell's host: the agent's drafts and hotkeys never see them", leaked === 0 && !!shellNode);
const agentKey = document.createElement("textarea"); termPanel.appendChild(agentKey);
bubbleFire(agentKey, "keydown", { key: "a" });
ok("(while the agent terminal's keys still reach the page)", leaked === 1);

// ── keys a side shell shares with the app: copy, search, dictation (and nothing else) ──
ok("mouse tracking needs Alt here too, like the main terminal", terms[0].options.mouseEventsRequireAlt === true);
const sideKey = (extra) => { let prevented = false; const accepted = terms[0].keyHandler({ type: "keydown", key: "", code: "", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, preventDefault() { prevented = true; }, stopPropagation() {}, ...extra }); return { accepted, prevented }; };
terms[0].selection = "picked";
const sideCopy = sideKey({ ctrlKey: true, shiftKey: true, code: "KeyC", key: "C" });
ok("Ctrl+Shift+C copies in a side shell and is cancelled", sideCopy.accepted === false && sideCopy.prevented === true && terms[0].selection === "picked");
// A copy that fails (no clipboard, no execCommand) keeps the selection, so the next Ctrl+C is still a copy attempt.
const hadNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: () => Promise.reject(new Error("denied")) } }, configurable: true });
terms[0].selection = "kept";
const realExec = document.execCommand; document.execCommand = () => false;
ok("a failed Ctrl+C copy is still cancelled", sideKey({ ctrlKey: true, code: "KeyC", key: "c" }).accepted === false);
await new Promise((resolve) => setTimeout(resolve, 20));
ok("and keeps the selection", terms[0].selection === "kept");
document.execCommand = realExec;
let copied = "";
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (t) => { copied = t; } } }, configurable: true });
terms[0].selection = "picked";
ok("Ctrl+C copies, clears, and the second Ctrl+C is ^C", sideKey({ ctrlKey: true, code: "KeyC", key: "c" }).accepted === false && (await new Promise((resolve) => setTimeout(resolve, 20)), terms[0].selection === "") && copied === "picked" && sideKey({ ctrlKey: true, code: "KeyC", key: "c" }).accepted === true);
if (hadNavigator) Object.defineProperty(globalThis, "navigator", hadNavigator); else delete globalThis.navigator;
let dictations = 0, readAloud = 0;
hotkeys.registerHotkey("smart-dictation", "Ctrl+Alt+KeyM", () => { dictations++; });
hotkeys.registerHotkey("supertonic", "Ctrl+Alt+KeyR", () => { readAloud++; });
// Dictation types into the agent terminal's draft, so from a side shell it would land in the wrong place: no plugin
// hotkey fires here. The dictation chord is swallowed with a hint toast (once per press, not per repeat); any other
// plugin chord goes to the shell like any other key.
const dictationKey = sideKey({ ctrlKey: true, altKey: true, code: "KeyM", key: "m" });
await tick();
const hints = () => document.body.textContent.split("Dictation works in the agent terminal.").length - 1;
ok("the dictation chord is swallowed in a side shell, fires nothing, and says where dictation works", dictationKey.accepted === false && dictationKey.prevented === true && dictations === 0 && hints() === 1);
sideKey({ ctrlKey: true, altKey: true, code: "KeyM", key: "m", repeat: true }); await tick();
ok("a held dictation chord does not pile up toasts", hints() === 1);
ok("another plugin's chord is not swallowed and does not fire", sideKey({ ctrlKey: true, altKey: true, code: "KeyR", key: "r" }).accepted === true && readAloud === 0);
ok("plain typing is left to the shell", sideKey({ key: "m", code: "KeyM" }).accepted === true);
const sideBar = shellNode._walk().find((n) => n._cls.has("term-search"));
ok("the shell has its own search bar, hidden at first", !!sideBar && sideBar.hidden === true);
dom.docFire("keydown", { type: "keydown", ctrlKey: true, code: "KeyF", key: "f", target: terms[0].textarea, preventDefault() {}, stopImmediatePropagation() {} });
ok("Ctrl+F in a side shell opens that shell's search", sideBar.hidden === false);
const sideInput = sideBar._walk().find((n) => n._cls.has("term-search-input"));
dom.docFire("keydown", { type: "keydown", ctrlKey: true, code: "KeyF", key: "f", target: sideInput, preventDefault() {}, stopImmediatePropagation() {} });
ok("a second Ctrl+F closes it and sends ^F to the shell", sideBar.hidden === true && terms[0].inputs.at(-1) === "\x06");

// ── slot mapping follows visibility ──
presentInDock({ sessionId: "P", contentId: "DOC2", kind: "text", name: "doc2.txt", url: "/content/DOC2" }); await tick();
ok("a document opened beside the terminal covers the shell in its group", layout() === "T,DOC | shell:SH1,DOC2" && onOf(strips()[1]) === "DOC2");
let unsub = slotMessages("session.unsubscribe").at(-1);
ok("the hidden shell releases its slot", unsub && unsub.id === "SH1" && unsub.slot === "side1" && side.__sideShellsForTest()[0].slot === null);
tabEl("shell:SH1")._fire("click"); await tick();
sub = slotMessages("session.subscribe").at(-1);
ok("shown again, it takes a slot back", sub.id === "SH1" && sub.slot === "side1" && side.__sideShellsForTest()[0].slot === "side1");
ok("and keeps its xterm (no remount)", terms.length === 1);

// ── a second shell from the Terminal tab menu ──
const createsBefore = shellCreates().length;
menuFor("T").find((m) => m.textContent === "Open a side shell")._fire("click");
ok("the Terminal tab menu opens a side shell", shellCreates().length === createsBefore + 1);
created("SH2"); await tick();
ok("with groups already open it lands in the group beside the terminal", layout() === "T,DOC | shell:SH1,DOC2,shell:SH2" && onOf(strips()[1]) === "shell:SH2");
const state = Object.fromEntries(side.__sideShellsForTest().map((s) => [s.id, s.slot]));
ok("one slot each for what is on screen: SH2 holds a slot, the hidden SH1 does not", state.SH2 === "side1" && state.SH1 === null);
tabEl("shell:SH2")._fire("contextmenu", { clientX: 1, clientY: 1 });
document.querySelectorAll(".menu-item").find((m) => m.textContent === "Move to new group")._fire("click"); await tick();
tabEl("shell:SH1")._fire("click"); await tick();
const both = Object.fromEntries(side.__sideShellsForTest().map((s) => [s.id, s.slot]));
ok("two shells visible in two groups hold two different slots", layout() === "T,DOC | shell:SH1,DOC2 | shell:SH2" && both.SH1 && both.SH2 && both.SH1 !== both.SH2);

// ── closing ──
side.interceptSideShell({ type: "status", sessionId: "SH1", state: "working" });
confirmAnswer = false;
tabEl("shell:SH1").querySelector(".cd-tab-x")._fire("click", { stopPropagation() {} }); await tick();
ok("closing a busy shell asks first; declining keeps it", layout().includes("shell:SH1") && !ws.sent.some((m) => m.type === "session.close" && m.sessionId === "SH1"));
confirmAnswer = true;
tabEl("shell:SH1").querySelector(".cd-tab-x")._fire("click", { stopPropagation() {} }); await tick();
ok("accepting ends the shell and removes its tab", !layout().includes("shell:SH1") && ws.sent.some((m) => m.type === "session.close" && m.sessionId === "SH1"));
ok("its slot was released", ws.sent.filter((m) => m.type === "session.unsubscribe" && m.id === "SH1").length >= 2);
ok("its late session.closed is still kept from the store", side.interceptSideShell({ type: "session.closed", sessionId: "SH1" }) === true);
side.interceptSideShell({ type: "session.closed", sessionId: "SH2" }); await tick();
ok("a shell that exits takes its tab and slot with it", !layout().includes("shell:SH2") && ws.sent.some((m) => m.type === "session.unsubscribe" && m.id === "SH2") && terms[1].disposed);

// ── the cap ──
for (const id of ["SH3", "SH4", "SH5", "SH6"]) created(id);
await tick();
ok("at four side shells the menu row is disabled", menuFor("T").find((m) => m.textContent === "Open a side shell").disabled === true);
ok("and the shortcut asks for nothing", side.openSideShell("P") === false);
ok("the header button is disabled and says why, in its label too", headerBtn().getAttribute("aria-disabled") === "true" && /limit of 4 reached/.test(headerBtn().title) && /limit of 4 reached/.test(headerBtn().getAttribute("aria-label")));
const capCreates = shellCreates().length; headerBtn()._fire("click");
ok("clicking it at the cap asks for nothing", shellCreates().length === capCreates);
ok("the Terminal tab menu row is disabled by the same gate", menuFor("T").find((m) => m.textContent === "Open a side shell").disabled === true);
side.interceptSideShell({ type: "session.created", sessionId: "SH6", sideOf: "P", name: "Shell 6", live: false, resumable: true }); await tick();
ok("a shell paused by an engine stop frees a place: button and menu agree", headerBtn().getAttribute("aria-disabled") === "false" && !!(await menuAction("P")));
created("SH6"); await tick();
ok("resumed, it is back at the cap: button and menu agree", headerBtn().getAttribute("aria-disabled") === "true" && !(await menuAction("P")));
ok("and the session menu drops the row", !(await menuAction("P")));
store.applyEvent({ type: "session.closed", sessionId: "P" }); await tick();
ok("when the agent session goes, its side shells are forgotten", side.__sideShellsForTest().length === 0);

// ── narrow and mobile: a tab ──
store.applyEvent({ type: "session.created", sessionId: "Q", provider: "claude-code", name: "Agent 2", cwd: "/tmp", live: true, pid: 2 });
store.select("Q"); await tick();
document.body.classList.add("mobile-ui"); resizeCallbacks.forEach((fn) => fn());
const beforeQ = shellCreates().length;
ok("a new session's header button is enabled again", headerBtn().hidden === false && headerBtn().getAttribute("aria-disabled") === "false");
headerBtn()._fire("click");
ok("the header button opens a side shell for the session on screen", shellCreates().length === beforeQ + 1 && shellCreates().at(-1).sideOf === "Q");
side.interceptSideShell({ type: "session.created", sessionId: "QS", sideOf: "Q", name: "Shell 1", live: true }); await tick();
ok("on a phone a side shell opens as a tab", strips().length === 0 && tabsOf(paneTabs).join() === "T,shell:QS" && side.__sideShellsForTest().find((s) => s.id === "QS").slot);
document.body.classList.remove("mobile-ui");

// ── a dormant side shell gets no tab (Reopen comes later) ──
side.interceptSideShell({ type: "session.created", sessionId: "QD", sideOf: "Q", name: "Shell 2", live: false }); await tick();
ok("a dormant side shell is kept out of the store and gets no tab", !store.sessions.has("QD") && !layout().includes("shell:QD"));

// ── a client-built tab comes back into its saved group (a stand-in for the Changes view's restorer) ──
const { registerRestorer } = await import("../public/js/fork-groups.js");
registerRestorer("workspace:$core/files", (sessionId) => dock.openWorkspaceTab("$core", { id: "files", title: "Files", build: () => document.createElement("div") }, { sessionId, background: true }));
localStorage.setItem("clideck.groups.v1:F", JSON.stringify({ dir: "row", sizes: [0.5, 0.5], term: 0, focus: 0,
  groups: [{ active: "terminal", tabs: ["terminal"] }, { active: "workspace:$core/files", tabs: ["workspace:$core/files"] }] }));
store.applyEvent({ type: "session.created", sessionId: "F", provider: "claude-code", name: "Agent 3", cwd: "/tmp", live: true, pid: 3 });
store.select("F"); await tick();
ok("a saved layout with Files open reopens Files in its group on load", layout() === "T | files" && focusedIndex() === 0);

// ── a session restored in the background and first opened after its restore window keeps its layout ──
const { __flushGroupsForTest } = await import("../public/js/fork-groups.js");
const bgKey = "clideck.groups.v1:BG";
localStorage.setItem(bgKey, JSON.stringify({ dir: "row", sizes: [0.5, 0.5], term: 0, focus: 0,
  groups: [{ active: "terminal", tabs: ["terminal"] }, { active: "workspace:$core/shell:BGS", tabs: ["workspace:$core/shell:BGS"] }] }));
localStorage.setItem("clideck.groups.v1:BF", JSON.stringify({ dir: "row", sizes: [0.5, 0.5], term: 0, focus: 0,
  groups: [{ active: "terminal", tabs: ["terminal"] }, { active: "workspace:$core/files", tabs: ["workspace:$core/files"] }] }));
store.applyEvent({ type: "session.created", sessionId: "BG", provider: "claude-code", name: "Agent 4", cwd: "/tmp", live: true, pid: 4 });
store.applyEvent({ type: "session.created", sessionId: "BF", provider: "claude-code", name: "Agent 5", cwd: "/tmp", live: true, pid: 5 });
side.interceptSideShell({ type: "session.created", sessionId: "BGS", sideOf: "BG", name: "Shell 1", live: true });
await tick();
const realNow = Date.now;
Date.now = () => realNow() + 11000;                   // the user opens these sessions long after the reload
store.select("BG"); await tick();
ok("a background side shell keeps its group when its session is first opened after the restore window", layout() === "T | shell:BGS");
__flushGroupsForTest();
ok("and the stored layout is kept, not rewritten as one group", JSON.parse(localStorage.getItem(bgKey) || "null")?.groups?.length === 2);
store.select("BF"); await tick();
ok("so does a background Files tab", layout() === "T | files");
Date.now = realNow;

// ── side shell restored before inventory advertises slots subscribes once slots become ready ──
resumeTerminal({ type: "sessions.inventory", ids: ["BG"] });   // slots off (simulating fresh load before inventory)
store.applyEvent({ type: "session.created", sessionId: "RELOAD", provider: "claude-code", name: "Reload", cwd: "/tmp", live: true, pid: 6 });
localStorage.setItem("clideck.groups.v1:RELOAD", JSON.stringify({ dir: "row", sizes: [0.5, 0.5], term: 0, focus: 0,
  groups: [{ active: "terminal", tabs: ["terminal"] }, { active: "workspace:$core/shell:RSH", tabs: ["workspace:$core/shell:RSH"] }] }));
store.select("RELOAD"); await tick();
side.interceptSideShell({ type: "session.created", sessionId: "RSH", sideOf: "RELOAD", name: "Reload Shell", live: true });
await tick();
ok("before inventory advertises slots, restored side shell has no slot yet", side.__sideShellsForTest().find((s) => s.id === "RSH")?.slot === null);
ws.sent.length = 0;
resumeTerminal({ type: "sessions.inventory", ids: ["BG", "RELOAD", "RSH"], features: ["slots"] });
await tick();
ok("once inventory advertises slots, restored side shell subscribes immediately (not blank on reload)",
  side.__sideShellsForTest().find((s) => s.id === "RSH")?.slot === "side1"
  && slotMessages("session.subscribe").some((m) => m.id === "RSH" && m.slot === "side1"));

// ── Ctrl+Alt+. into side shell focuses xterm (node._focus) ──
document.activeElement = document.body;
dom.winFire("keydown", { ctrlKey: true, altKey: true, code: "Period", stopPropagation() {} });
await tick();
const rshTerm = terms.at(-1);
ok("Ctrl+Alt+. into a side shell focuses its xterm", focusedIndex() === 1 && document.activeElement === rshTerm.textarea);

// ── unmeasured side shell does not stamp shell.sent right after forgetSize ──
ok("unmeasured side shell keeps sent empty so first real fit sends resize",
  side.__sideShellsForTest().find((s) => s.id === "RSH")?.sent === "");

// ── closing an unviewed (background) side shell tab still sends session.close ──
ws.sent.length = 0;
side.interceptSideShell({ type: "session.created", sessionId: "UNVIEWED", sideOf: "RELOAD", name: "Unviewed", live: true });
await tick();
ok("background side shell tab is present without being built yet", layout().includes("shell:UNVIEWED"));
tabEl("shell:UNVIEWED").querySelector(".cd-tab-x")._fire("click", { stopPropagation() {} });
await tick();
ok("closing an unviewed side shell tab still invokes beforeClose and sends session.close",
  !layout().includes("shell:UNVIEWED") && ws.sent.some((m) => m.type === "session.close" && m.sessionId === "UNVIEWED"));

// ── two-pass syncSlots: 4 side shells across 3 slots (no slot starvation) ──
store.applyEvent({ type: "session.created", sessionId: "FOUR", provider: "claude-code", name: "Four", cwd: "/tmp", live: true, pid: 7 });
store.select("FOUR"); await tick();
for (const id of ["F1", "F2", "F3", "F4"]) {
  side.interceptSideShell({ type: "session.created", sessionId: id, sideOf: "FOUR", name: id, live: true });
}
await tick();
tabEl("shell:F1")._fire("contextmenu", { clientX: 1, clientY: 1 });
document.querySelectorAll(".menu-item").find((m) => m.textContent === "Move to new group")._fire("click"); await tick();
tabEl("shell:F2")._fire("contextmenu", { clientX: 1, clientY: 1 });
document.querySelectorAll(".menu-item").find((m) => m.textContent === "Move to new group")._fire("click"); await tick();
tabEl("shell:F3")._fire("click"); await tick();
const three = Object.fromEntries(side.__sideShellsForTest().filter((s) => s.parent === "FOUR").map((s) => [s.id, s.slot]));
ok("3 visible side shells occupy all 3 slots while the 4th holds none", !!(three.F1 && three.F2 && three.F3) && three.F4 === null);
tabEl("shell:F4")._fire("click"); await tick();
const swapped = Object.fromEntries(side.__sideShellsForTest().filter((s) => s.parent === "FOUR").map((s) => [s.id, s.slot]));
ok("switching from F3 to F4 releases F3's slot first so F4 acquires it without starvation", swapped.F3 === null && !!swapped.F4);

// ── session.create.result failure clears opening & openSideShell includes theme/touchUi and guards store.connected ──
ws.sent.length = 0;
store.applyEvent({ type: "session.created", sessionId: "CRE", provider: "claude-code", name: "Cre", cwd: "/tmp", live: true, pid: 8 });
store.select("CRE"); await tick();
ok("openSideShell sends theme and touchUi", side.openSideShell("CRE") === true && typeof shellCreates().at(-1)?.theme === "string" && typeof shellCreates().at(-1)?.touchUi === "boolean");
const interceptedFail = side.interceptSideShell({ type: "session.create.result", sideOf: "CRE", success: false, error: "spawn failed" });
ok("failed session.create.result for sideOf is intercepted and shows a toast", interceptedFail === true && !!document.querySelector(".toast"));
presentInDock({ sessionId: "CRE", contentId: "CDOC", kind: "text", name: "c.txt", url: "/content/CDOC" }); await tick();
store.setConnected(false);
ok("openSideShell refuses when disconnected", side.openSideShell("CRE") === false);
ok("the header button is disabled while disconnected", headerBtn().getAttribute("aria-disabled") === "true" && /not connected/.test(headerBtn().title));
ok("and so is the Terminal tab menu row", menuFor("T").find((m) => m.textContent === "Open a side shell")?.disabled === true);
store.setConnected(true);
ok("and enabled again on reconnect", headerBtn().getAttribute("aria-disabled") === "false");

// ── the sidebar session menu, for a session that is not on screen ──
store.applyEvent({ type: "session.created", sessionId: "ROW", provider: "claude-code", name: "Row", cwd: "/tmp", live: true, pid: 9 });
store.applyEvent({ type: "session.created", sessionId: "DORM", provider: "claude-code", name: "Dormant", cwd: "/tmp", live: false });
await tick();
ok("a dormant session's menu offers no side shell", !(await menuAction("DORM")));
const rowAction = await menuAction("ROW");
const beforeRow = shellCreates().length;
ok("the row action runs", store.activeId === "CRE" && (await runAction(rowAction, rowAction.context)) === true);
ok("it selects that session, then asks for its side shell", store.activeId === "ROW" && shellCreates().length === beforeRow + 1 && shellCreates().at(-1).sideOf === "ROW");
store.select("DORM"); await tick();
ok("the header button hides for a dormant session", headerBtn().hidden === true);

// ── a shell announced before its parent still gets its tab once the parent is known ──
side.interceptSideShell({ type: "session.created", sessionId: "LS", sideOf: "LATE", name: "Late shell", live: true }); await tick();
store.applyEvent({ type: "session.created", sessionId: "LATE", provider: "claude-code", name: "Late", cwd: "/tmp", live: true, pid: 11 });
store.select("LATE"); await tick();
ok("a side shell whose session.created came before its parent's gets a tab when the parent arrives", layout().includes("shell:LS"));

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} side shell checks passed`);
process.exit();
