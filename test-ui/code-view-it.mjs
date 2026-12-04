// IT — the fork code view (public/js/fork-code-view.js). The CodeMirror bundle is replaced by a stand-in, because
// the fake DOM cannot run CodeMirror; what is under test is the decision: which previews use the bundle and which
// fall back to the core renderText, and that read-along text and cleanup still work.
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
for (const id of ["pane-tabs", "pane-body", "term-panel"]) {
  const node = document.createElement("div"); node.id = id; document.body.appendChild(node);
}
const payloads = {};
globalThis.fetch = async (url) => {
  if (!(url in payloads)) return { ok: false, status: 404, text: async () => "" };
  return { ok: true, text: async () => payloads[url], json: async () => ({}) };
};

const { store } = await import("../public/js/store.js");
const { initContentDock, presentInDock, getActiveViewerText } = await import("../public/js/ui/content-dock.js");
const { initCodeView, __setCodeBundleLoader, heavyReason, LIMITS } = await import("../public/js/fork-code-view.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: true });
initContentDock();
initCodeView();

let loads = 0, opened = [], destroyed = 0;
const stub = {
  matchLanguage: (name) => (/\.py$/.test(name) ? "Python" : /\.ts$/.test(name) ? "TypeScript" : null),
  openView: async ({ parent, doc, name }) => {
    opened.push(name);
    const body = document.createElement("div"); body.className = "cm-editor"; parent.appendChild(body);
    return { language: /\.py$/.test(name) ? "Python" : "TypeScript", lines: () => doc.split("\n").length, text: () => doc, destroy: () => { destroyed++; }, mark() {},
      isDirty: () => false, setWrap() {}, markSaved() {}, setText() {}, setEditable() {}, focus() {} };
  },
};
const show = async (id, name, text) => {
  payloads["/c/" + id] = text;
  presentInDock({ sessionId: "S", contentId: id, kind: "text", name, url: "/c/" + id });
  await tick();
};
// Closed-over tabs stay mounted (hidden), so every check looks inside the newest preview only.
const cur = () => [...document.querySelectorAll(".cd-code, .cd-render")].at(-1);
const hasCode = () => !!cur().querySelector(".cv-editor");
const hasPlain = () => !!cur().querySelector(".ct-text-body");
const lang = () => cur().querySelector(".cv-lang").textContent;

// 1. The bundle cannot load: the core view, unchanged.
__setCodeBundleLoader(async () => { loads++; throw new Error("404"); });
await show("a", "tool.py", "print(1)\nprint(2)");
ok("a missing bundle falls back to the plain text view with the same text", hasPlain() && !hasCode() && cur().querySelector(".ct-text-body").textContent === "print(1)\nprint(2)");
ok("the fallback still reads through the DOM for read-along", await getActiveViewerText("a") === "print(1)\nprint(2)");

// 2. The bundle loads: a recognised language gets the code view.
__setCodeBundleLoader(async () => { loads++; return stub; });
await show("b", "run.py", "import os\n\nprint(os.name)\n");
ok("a recognised language opens the code view", hasCode() && !cur().querySelector(".cd-error"));
ok("the language and line count are shown", /Python/.test(lang()) && /4 lines/.test(lang()));
ok("the view says it is read-only", /Read-only/.test(cur().querySelector(".cv-note").textContent));
ok("read-along text comes from the whole document, not the DOM", await getActiveViewerText("b") === "import os\n\nprint(os.name)");

// 3. Names that must not use it.
const before = loads;
await show("c", "notes.txt", "plain words");
ok(".txt stays on the plain view and never loads the bundle", hasPlain() && !hasCode() && loads === before);
await show("d", "server.log", "line\n");
ok(".log stays on the plain view and never loads the bundle", hasPlain() && !hasCode() && loads === before);
await show("e", "data.xyz", "some words");
ok("an unrecognised extension falls back to the plain view", hasPlain() && !hasCode() && cur().querySelector(".ct-text-body").textContent === "some words");
ok("a recognised name picks its own language", (await show("f", "main.ts", "const a = 1;"), /TypeScript/.test(lang())));

// 4. Size and long-line fallbacks.
ok("heavyReason flags a long line", heavyReason("a\n" + "x".repeat(LIMITS.line + 1) + "\nb") === "long-line");
ok("heavyReason accepts a line at the limit", heavyReason("x".repeat(LIMITS.line)) === "");
ok("heavyReason flags a very large file", heavyReason("x\n".repeat(LIMITS.chars / 2 + 1)) === "large");
const opens = opened.length;
await show("g", "wide.py", "x = '" + "y".repeat(LIMITS.line + 5) + "'");
ok("a very long line falls back without opening the editor", opened.length === opens && hasPlain() && !hasCode());
await show("h", "huge.py", "x\n".repeat(LIMITS.chars / 2 + 10));
ok("a file over the size limit falls back without opening the editor", opened.length === opens && hasPlain() && !hasCode());

// 5. The bundle opening fails after matching: still the plain view.
__setCodeBundleLoader(async () => ({ ...stub, openView: async () => { throw new Error("chunk 404"); } }));
await show("i", "late.py", "a = 1");
ok("a language chunk that fails to load falls back", hasPlain() && !hasCode() && cur().querySelector(".ct-text-body").textContent === "a = 1");

// 6. The editor is destroyed with its tab.
__setCodeBundleLoader(async () => stub);
await show("j", "bye.py", "a = 1");
const gone = destroyed;
const tab = [...document.querySelectorAll(".cd-tab")].find((t) => (t.textContent || "").includes("bye.py"));
tab.querySelector(".cd-tab-x")._fire("click");
await tick();
ok("closing the tab destroys the editor", destroyed === gone + 1);

// 7. Read-along marks through the code view (a decoration, not a DOM range) at the right offsets.
{
  const { startReadAlong, updateReadAlong, stopReadAlong } = await import("../public/js/ui/read-along.js");
  const marks = [];
  globalThis.Highlight = class { add() {} clear() {} };
  globalThis.CSS = { highlights: { set() {}, delete() {} } };
  __setCodeBundleLoader(async () => ({ ...stub, openView: async (args) => ({ ...(await stub.openView(args)), mark: (a, b) => marks.push(a == null ? null : [a, b]) }) }));
  const doc = "import os\n\nprint(os.name)\n";
  await show("k", "speak.py", doc);
  const sourceText = "import os\n\nprint(os.name)";
  const cues = [{ start: 0, end: 1, textStart: 0, textEnd: 9 }, { start: 1, end: 2, textStart: 11, textEnd: 25 }];
  ok("a read-along over the code view starts", startReadAlong({ surface: "viewer", sessionId: "S", contentId: "k", sourceText, sourceOffset: 0, cues }) === true);
  updateReadAlong(0.1); updateReadAlong(1.1);
  const last = marks.filter(Boolean);
  ok("each cue marks its own span of the document", last.length === 2 && doc.slice(...last[0]) === "import os" && doc.slice(...last[1]) === "print(os.name)");
  stopReadAlong();
  ok("stopping clears the mark", marks.at(-1) === null);
}

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} code view checks passed`);
