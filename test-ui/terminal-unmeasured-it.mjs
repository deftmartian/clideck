// IT — a terminal that cannot be measured when it subscribes (hidden behind a preview tab on reconnect) claims no
// PTY size, and the size it last sent is forgotten, so the first real fit after it is shown always tells the
// engine — even when it computes the same dims it sent before.
import { installFakeDom, installFakeWs } from "./fakedom.mjs";
installFakeDom();
const ws = installFakeWs();
const el = (tag, id, parent = document.body) => { const node = document.createElement(tag); node.id = id; parent.appendChild(node); return node; };
for (const id of ["term", "term-head", "th-avatar", "th-chip", "th-copy", "th-meta", "th-name", "th-rename", "rp", "rp-empty", "rp-empty-big", "rp-empty-sub", "scroll-btn"]) el("div", id);
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", paddingBottom: "0" });
const observers = [];
globalThis.ResizeObserver = class { constructor(fn) { observers.push(fn); } observe() {} disconnect() {} };
class FakeTerminal {
  constructor(options) {
    this.options = { ...options }; this.cols = options.cols; this.rows = options.rows; this.modes = { bracketedPasteMode: true };
    this.buffer = { active: { viewportY: 0, baseY: 0, getLine: () => null } };
    this._core = { _renderService: { dimensions: { css: { cell: { width: 8, height: 16 } } } }, viewport: { scrollBarWidth: 0 } };
  }
  open(host) { const vp = el("div", "", host); vp.className = "xterm-viewport"; this.textarea = el("textarea", "", host); }
  attachCustomKeyEventHandler() {} onData() {} onScroll() {} onResize() { return { dispose() {} }; } registerLinkProvider() {} reset() {} clear() {}
  write(_data, done) { done?.(); } resize(cols, rows) { this.cols = cols; this.rows = rows; }
  scrollToBottom() {} focus() { this.textarea.focus(); }
}
window.Terminal = FakeTerminal;
window.Unicode11Addon = { Unicode11Addon: class { activate(term) { term.unicode = { activeVersion: "6" }; } } };
FakeTerminal.prototype.loadAddon = function (addon) { addon.activate(this); };

const { store } = await import("../public/js/store.js");
const { connectWs, sendAttachmentInput, reconnectWs } = await import("../public/js/ws.js");
const { initTerminal, __sentDimsForTest } = await import("../public/js/ui/terminal.js");
const { resumeTerminal } = await import("../public/js/terminal-stream.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const mount = document.getElementById("term");
mount.clientWidth = 800; mount.clientHeight = 480;
initTerminal();
connectWs(); await wait(20);
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: true, pid: 1 });
store.select("S"); await wait(30);
observers.forEach((fn) => fn()); await wait(150);
const resizes = () => ws.sent.filter((m) => m.type === "resize" && m.sessionId === "S");
ok("a measured terminal sends its size", resizes().length >= 1 && __sentDimsForTest().get("S") === "100x30");

// Reconnect while a preview covers the terminal: nothing can be measured.
mount.clientWidth = 0; mount.clientHeight = 0;
ws.clear();
resumeTerminal({ type: "sessions.inventory", ids: ["S"], features: ["slots"] });
await wait(20);
const sub = ws.sent.filter((m) => m.type === "session.subscribe").at(-1);
ok("the unmeasured subscribe claims no size", sub && sub.claimResize === false);
ok("and forgets the size it last sent for that session", !__sentDimsForTest().has("S"));

// Back to the terminal: the first real fit sends, although it computes the same 100x30 as before.
mount.clientWidth = 800; mount.clientHeight = 480;
observers.forEach((fn) => fn()); await wait(150);
ok("the first real fit after it always sends the size", resizes().some((m) => m.cols === 100 && m.rows === 30));

// Active session respawns (dormant->live resume and live->new-pid restart) clear sentDims and resubscribe with snapshot.
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: false, pid: null });
ws.clear();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: true, pid: 2 });
await wait(20);
const resumeSub = ws.sent.filter((m) => m.type === "session.subscribe" && m.id === "S").at(-1);
ok("dormant->live resume on active session resubscribes with snapshot", !!resumeSub && resumeSub.strategy === "snapshot");

__sentDimsForTest().set("S", "100x30");
ws.clear();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: true, pid: 3, restarted: true });
await wait(20);
const restartSub = ws.sent.filter((m) => m.type === "session.subscribe" && m.id === "S").at(-1);
ok("live->new-pid restart on active session clears sentDims and resubscribes with snapshot", !!restartSub && restartSub.strategy === "snapshot" && !__sentDimsForTest().has("S"));

// Pending attachment receipts fail immediately when the WebSocket closes (never stuck for 10s).
let receipt = null;
const sentAttachment = sendAttachmentInput({ type: "input", sessionId: "S", data: "hi", paths: ["/tmp/a"] }, (okFlag, err) => { receipt = { ok: okFlag, err }; });
reconnectWs();
ok("ws.onclose fails pending attachment receipts immediately", sentAttachment === true && receipt && receipt.ok === false && /uncertain/i.test(receipt.err));

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} unmeasured-terminal checks passed`);
process.exit();
