// IT — editing in the fork code view (public/js/fork-code-view.js): the Edit toggle, the dirty dot, saving through
// the content route with the file's own line endings, the conflict banner, and the close / reload guards. The
// CodeMirror bundle and the engine are stand-ins: what is under test is the page logic around them.
import { installFakeDom } from "./fakedom.mjs";
const dom = installFakeDom();
for (const id of ["pane-tabs", "pane-body", "term-panel"]) {
  const node = document.createElement("div"); node.id = id; document.body.appendChild(node);
}
globalThis.TextEncoder = globalThis.TextEncoder || (await import("node:util")).TextEncoder;

// ── a file on a pretend disk, served as /content/<id> and through the edit routes ──
const disk = { text: "a = 1\n", revision: "r1", writable: true, reason: "" };
let calls = [], saveError = null, revisionN = 1;
const respond = (status, body) => ({ ok: status < 400, status, text: async () => String(body), json: async () => body });
globalThis.fetch = async (url, options = {}) => {
  const method = options.method || "GET";
  if (String(url).startsWith("/content/")) return respond(200, disk.text);
  const entry = { method, url: String(url), body: options.body ? JSON.parse(options.body) : null }; calls.push(entry);
  if (method === "GET") return respond(200, disk.writable ? { ok: true, writable: true, text: disk.text, revision: disk.revision } : { ok: true, writable: false, reason: disk.reason, message: "x" });
  if (saveError) return respond(saveError.status, { ok: false, error: saveError.code, message: saveError.message });
  if (entry.body.revision !== disk.revision) return respond(409, { ok: false, error: "conflict", message: "The file changed on disk." });
  disk.text = entry.body.text; disk.revision = "r" + (++revisionN);
  return respond(200, { ok: true, revision: disk.revision });
};
let confirmAnswer = true, confirms = [];
globalThis.confirm = (message) => { confirms.push(message); return confirmAnswer; };

const { store } = await import("../public/js/store.js");
const { initContentDock, presentInDock } = await import("../public/js/ui/content-dock.js");
const { initCodeView, __setCodeBundleLoader } = await import("../public/js/fork-code-view.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/tmp", live: true });
initContentDock();
initCodeView();

// The stand-in editor: a string buffer with the controller surface the page uses.
let editors = [];
const bundle = {
  matchLanguage: (name) => (/\.py$/.test(name) ? "Python" : null),
  openView: async ({ doc, onChange, onSave }) => {
    const e = { doc, saved: doc, editable: false, dirty: false, onChange, onSave, destroyed: false, focused: 0 };
    const sync = () => { const now = e.doc !== e.saved; if (now !== e.dirty) { e.dirty = now; e.onChange(now); } };
    Object.assign(e, {
      language: "Python", lines: () => e.doc.split("\n").length, text: () => e.doc, isDirty: () => e.dirty, mark() {},
      markSaved(t) { e.saved = t === undefined ? e.doc : t; sync(); }, setText(t) { e.doc = t; e.saved = t; sync(); },
      setEditable(on) { e.editable = on; }, setWrap(on) { e.wrap = on; }, focus() { e.focused++; }, destroy() { e.destroyed = true; },
      type(t) { if (!e.editable) return; e.doc = t; sync(); },
    });
    editors.push(e);
    return e;
  },
};
__setCodeBundleLoader(async () => bundle);

const cur = () => [...document.querySelectorAll(".cd-code, .cd-render")].at(-1);
const q = (sel) => cur().querySelector(sel);
const tools = () => cur()._viewerTools;
const edit = () => tools().querySelector(".cv-edit");
const saveBtn = () => tools().querySelector(".cv-save");
const note = () => q(".cv-note").textContent;
const tabOf = (name) => [...document.querySelectorAll(".cd-tab")].find((t) => (t.textContent || "").includes(name));
const open = async (id, name, sourcePath) => {
  presentInDock({ sessionId: "S", contentId: id, kind: "text", name, url: "/content/" + id, sourcePath });
  await tick();
  return editors.at(-1);
};

// 1. Inline and oversized previews stay read-only, with a notice.
let editor = await open("inline", "piped.py", "");
ok("an inline preview offers a disabled Edit with the reason", edit().disabled && /no file to save to/.test(note()) && /^Read-only/.test(note()));
disk.text = "xx\n".repeat(400 * 1024);
editor = await open("big", "big.py", "/w/big.py");
ok("a file over 1 MiB opens read-only with a notice", edit().disabled && /Over 1 MiB/.test(note()));
disk.text = "a = 1\n"; calls = [];

// 1b. The wrap toggle persists per browser and drives the editor.
{
  const e = await open("wrapme", "wrap.py", "/w/wrap.py");
  const wrap = tools().querySelector(".cv-wrap");
  ok("wrap defaults to off", wrap.getAttribute("aria-pressed") === "false" && !e.wrap);
  wrap._fire("click");
  ok("toggling wrap reconfigures the editor, updates the button and is remembered", e.wrap === true && wrap.getAttribute("aria-pressed") === "true" && localStorage.getItem("clideck.codeWrap") === "1");
  const again = await open("wrapme2", "wrap2.py", "/w/wrap2.py");
  ok("the next code view starts wrapped", tools().querySelector(".cv-wrap").getAttribute("aria-pressed") === "true");
  tools().querySelector(".cv-wrap")._fire("click");
  ok("and can be turned off again", localStorage.getItem("clideck.codeWrap") === "0" && again.wrap === false);
  ok("the toggle reaches every open code view, editor and button", e.wrap === false && wrap.getAttribute("aria-pressed") === "false");
  wrap._fire("click");
  ok("toggling in the first tab repaints the second too", again.wrap === true && tools().querySelector(".cv-wrap").getAttribute("aria-pressed") === "true");
  wrap._fire("click");
}

// 2. Edit toggle: read-only by default; turning it on checks the file and makes the editor editable.
editor = await open("f1", "tool.py", "/w/tool.py");
ok("read-only by default", !editor.editable && /Read-only/.test(note()) && saveBtn().hidden === true && !edit().disabled);
edit()._fire("click"); await tick();
ok("Edit reads the file through the content route (never a client path)", calls.length === 1 && calls[0].url === "/api/content/f1/source?sessionId=S" && calls[0].method === "GET");
ok("then the editor is editable and focused", editor.editable && editor.focused === 1 && /Editing/.test(note()) && saveBtn().hidden === false && saveBtn().disabled === true);

// 3. Typing marks the tab dirty; saving posts the text with the revision and clears it.
editor.type("a = 2\n"); await tick();
ok("typing marks the tab with an unsaved dot", /dirty/.test(tabOf("tool.py").className) && !!tabOf("tool.py").querySelector(".cd-tab-dirty") && /Unsaved/.test(note()) && saveBtn().disabled === false);
calls = [];
saveBtn()._fire("click"); await tick();
const post = calls.find((c) => c.method === "POST");
ok("Save posts to the content save route with session, text and revision", post && post.url === "/api/content/f1/save" && post.body.sessionId === "S" && post.body.text === "a = 2\n" && post.body.revision === "r1");
ok("the disk has the new text and the tab is clean", disk.text === "a = 2\n" && !editor.dirty && !tabOf("tool.py").querySelector(".cd-tab-dirty") && note() === "Saved");
editor.onSave(); await tick();
ok("Ctrl+S with nothing to save sends nothing", calls.filter((c) => c.method === "POST").length === 1);
editor.type("a = 3\n"); editor.onSave(); await tick();
ok("Ctrl+S saves", disk.text === "a = 3\n" && disk.revision === "r3");

// 4. Leaving edit mode with changes asks first and restores the file's text.
editor.type("a = 4\n"); await tick();
confirms = []; confirmAnswer = false;
edit()._fire("click"); await tick();
ok("Stop editing with unsaved changes asks, and No keeps editing", confirms.length === 1 && editor.editable && editor.doc === "a = 4\n");
confirmAnswer = true;
edit()._fire("click"); await tick();
ok("Yes discards: back to the saved text, read-only, clean", !editor.editable && editor.doc === "a = 3\n" && !editor.dirty && !tabOf("tool.py").querySelector(".cd-tab-dirty"));

// 5. CRLF files keep their line endings; mixed endings are refused.
disk.text = "one\r\ntwo\r\n"; disk.revision = "c1";
editor = await open("crlf", "win.py", "/w/win.py");
edit()._fire("click"); await tick();
ok("a CRLF file is edited with LF and saved back as CRLF", editor.doc === "one\ntwo\n");
editor.type("one\ntwo\nthree\n"); calls = []; editor.onSave(); await tick();
ok("CRLF preserved on save", calls.find((c) => c.method === "POST").body.text === "one\r\ntwo\r\nthree\r\n");
disk.text = "one\r\ntwo\n"; disk.revision = "m1";
editor = await open("mixed", "mixed.py", "/w/mixed.py");
edit()._fire("click"); await tick();
ok("mixed line endings are refused", edit().disabled && !editor.editable && /Mixed line endings/.test(note()));

// 6. Disk changes: silent reload when clean, banner when dirty; before-save revision check.
disk.text = "v1\n"; disk.revision = "d1";
editor = await open("watch", "watch.py", "/w/watch.py");
edit()._fire("click"); await tick();
disk.text = "v2 from outside\n"; disk.revision = "d2";
dom.winFire("focus"); await tick();
ok("a clean buffer reloads silently when the file changes", editor.doc === "v2 from outside\n" && !editor.dirty && q(".cv-banner").hidden === true && /Reloaded/.test(note()));
editor.type("mine\n"); await tick();
disk.text = "v3 from outside\n"; disk.revision = "d3";
dom.winFire("focus"); await tick();
const banner = q(".cv-banner");
ok("a dirty buffer gets a Reload / Keep mine banner and keeps the text", banner.hidden === false && editor.doc === "mine\n" && banner.querySelectorAll(".cv-btn").length === 2 && /changed on disk/.test(banner.textContent));
const [reload, keep] = banner.querySelectorAll(".cv-btn");
keep._fire("click"); await tick();
ok("Keep mine hides the banner and says Save overwrites", banner.hidden === true && editor.doc === "mine\n" && /overwrites/.test(note()));
editor.type("v2 from outside\n"); await tick();
ok("after Keep mine, undoing back to the pre-change text still reads as unsaved (the disk differs)", editor.dirty && saveBtn().disabled === false && !!tabOf("watch.py").querySelector(".cd-tab-dirty"));
editor.type("mine\n"); await tick();
calls = []; editor.onSave(); await tick();
ok("saving after Keep mine writes with the new revision", disk.text === "mine\n" && calls.find((c) => c.method === "POST").body.revision === "d3");
editor.type("mine again\n"); await tick();
disk.text = "v4 from outside\n"; disk.revision = "d4";
calls = []; editor.onSave(); await tick();
ok("a change since the last look is caught before the write: banner, no POST", !calls.some((c) => c.method === "POST") && q(".cv-banner").hidden === false && disk.text === "v4 from outside\n");
const [reload2] = q(".cv-banner").querySelectorAll(".cv-btn");
reload2._fire("click"); await tick();
ok("Reload takes the disk text and clears the dirty state", editor.doc === "v4 from outside\n" && !editor.dirty && q(".cv-banner").hidden === true);
// A conflict the server reports (the file changed after the pre-check) surfaces the same banner.
editor.type("late edit\n"); await tick();
const realFetch = globalThis.fetch; let first = true;
globalThis.fetch = async (url, options = {}) => {
  if (options.method === "POST" && first) { first = false; disk.text = "raced\n"; disk.revision = "d5"; return respond(409, { ok: false, error: "conflict", message: "The file changed on disk." }); }
  return realFetch(url, options);
};
editor.onSave(); await tick();
ok("a server conflict surfaces the banner", q(".cv-banner").hidden === false && editor.doc === "late edit\n");
globalThis.fetch = realFetch;
q(".cv-banner").querySelectorAll(".cv-btn")[0]._fire("click"); await tick();

// 7. Save errors are shown, not swallowed, and leave the buffer dirty.
editor.type("unsaved\n"); await tick();
saveError = { status: 409, code: "hard_link", message: "Use another editor for hard-linked files." };
editor.onSave(); await tick();
ok("a failed save keeps the buffer dirty and says why", editor.dirty && /hard-linked/.test(note()) && q(".cv-note").classList.contains("bad"));
saveError = null;
{
  const realFetch = globalThis.fetch; let typed = false;
  globalThis.fetch = async (url, options = {}) => {
    const response = await realFetch(url, options);
    if (options.method === "POST" && !typed) { typed = true; editor.type("typed during the save\n"); }
    return response;
  };
  editor.type("saved text\n"); editor.onSave(); await tick();
  ok("text typed while a save is in flight stays unsaved", disk.text === "saved text\n" && editor.dirty);
  editor.type("saved text\n"); await tick();
  ok("and typing back to what was saved reads clean (the baseline is the saved text)", !editor.dirty && saveBtn().disabled === true);
  globalThis.fetch = realFetch;
  editor.type("unsaved\n"); await tick();
}

// 8. Closing a tab with unsaved edits asks; unload is guarded; a tab dropped another way offers recovery.
let unloadEvent = { preventDefault() { this.prevented = true; } };
dom.winFire("beforeunload", unloadEvent);
ok("beforeunload is blocked while a buffer is dirty", unloadEvent.prevented === true);
confirms = []; confirmAnswer = false;
tabOf("watch.py").querySelector(".cd-tab-x")._fire("click"); await tick();
ok("closing a dirty tab asks and No keeps it", confirms.length === 1 && !!tabOf("watch.py") && !editor.destroyed);
confirmAnswer = true;
tabOf("watch.py").querySelector(".cd-tab-x")._fire("click"); await tick();
ok("Yes closes it and tears the editor down", !tabOf("watch.py") && editor.destroyed);
unloadEvent = { preventDefault() { this.prevented = true; } };
dom.winFire("beforeunload", unloadEvent);
ok("after close nothing blocks unload", unloadEvent.prevented !== true);

// 9. A tab replaced in place while dirty (an agent re-shows the file) offers the unsaved text back.
disk.text = "r1\n"; disk.revision = "p1";
editor = await open("rep", "rep.py", "/w/rep.py");
edit()._fire("click"); await tick();
editor.type("precious unsaved work\n"); await tick();
presentInDock({ sessionId: "S", contentId: "rep2", kind: "text", name: "rep.py", url: "/content/rep2", sourcePath: "/w/rep.py", replaces: "rep" });
await tick();
const recovery = document.querySelector(".files-recovery");
ok("a dirty tab that is replaced offers a recovery window with the text", !!recovery && recovery.querySelector("textarea").value === "precious unsaved work\n" && editor.destroyed);
ok("the recovery window says why it appeared, not 'the session closed'", /This tab closed before you saved/.test(recovery.textContent) && !/session closed/.test(recovery.textContent));
recovery.remove();

// 10. A tab closed while a save or a focus check is still reading the disk does nothing further.
disk.text = "s1\n"; disk.revision = "q1";
editor = await open("late", "late.py", "/w/late.py");
ok("the code view hands focus to its editor (Ctrl+Alt+. and tab moves use node._focus)", typeof cur()._focus === "function" && (() => { const before = editor.focused; cur()._focus(); return editor.focused === before + 1; })());
edit()._fire("click"); await tick();
editor.type("s2\n"); await tick();
{
  const realFetch = globalThis.fetch; let release = null, held = false;
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || "GET") === "GET" && String(url).startsWith("/api/") && !held) { held = true; await new Promise((resolve) => { release = resolve; }); }
    return realFetch(url, options);
  };
  calls = []; editor.onSave(); await tick();
  confirmAnswer = true;
  tabOf("late.py").querySelector(".cd-tab-x")._fire("click"); await tick();
  release(); await tick();
  ok("a save whose tab closed while it looked at the disk never writes", editor.destroyed && !calls.some((c) => c.method === "POST") && disk.text === "s1\n");
  globalThis.fetch = realFetch;
}

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} code edit checks passed`);
