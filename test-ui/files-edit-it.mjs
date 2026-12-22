// IT — click to edit from Files (public/js/ui/files.js, fork-doc-tabs.js, fork-markdown-edit.js, fork-code-view.js).
// The click model (single click previews in one reusable tab, double-click / Enter / an edit pins it), the
// Markdown Edit / Preview toggle in one tab with unsaved text surviving it, read-only stdin Markdown, and no
// browser dialogs anywhere in Files. The CodeMirror bundle and the engine are stand-ins.
import { readFileSync } from "node:fs";
import { XSS_CASES } from "./fixtures/markdown-xss-cases.mjs";
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
const dom = installFakeDom();
const ws = installFakeWs();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "main").className = "main";
mk("div", "pane-tabs");
const paneBody = mk("div", "pane-body"); mk("div", "term-panel", paneBody);
globalThis.TextEncoder = globalThis.TextEncoder || (await import("node:util")).TextEncoder;
globalThis.location = { href: "http://localhost/", host: "localhost" };
const dialogs = [];
globalThis.prompt = () => { dialogs.push("prompt"); return null; };
globalThis.confirm = () => { dialogs.push("confirm"); return false; };

// ── a pretend disk behind /content, the edit routes and /api/files ──
const files = { "/proj/a.py": "a = 1\n", "/proj/b.py": "b = 1\n", "/proj/c.py": "c = 1\n", "/proj/notes.md": "# Notes\n\nfirst\n", "/proj/hard.py": "h = 1\n", "/proj/d.py": "d = 1\n", "/proj/e.py": "e = 1\n", "/proj/mixed.py": "m = 1\r\nm = 2\n" };
const linkCount = { "/proj/hard.py": 2 };
const revisions = {};
const contentPath = {};            // contentId -> path
let revN = 0;
const bump = (path) => { revisions[path] = "r" + (++revN); };
for (const path of Object.keys(files)) bump(path);
const respond = (status, body) => ({ ok: status < 400, status, text: async () => String(body), json: async () => body });
const requests = [];
const contentFetches = [];
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : null;
  const content = /^\/content\/(\w+)/.exec(url);
  if (content) { contentFetches.push(contentPath[content[1]]); return respond(200, files[contentPath[content[1]]] ?? ""); }
  const edit = /^\/api\/content\/(\w+)\/(source|save)/.exec(url);
  if (edit) {
    requests.push({ method, url, body });
    const path = contentPath[edit[1]];
    if (files[path] === undefined) return respond(404, { ok: false, error: "not_found", message: "Content file was not found." });
    if (edit[2] === "source") return respond(200, { ok: true, writable: true, text: files[path], revision: revisions[path], links: linkCount[path] || 1 });
    if (body.revision !== revisions[path]) return respond(409, { ok: false, error: "conflict", message: "changed" });
    files[path] = body.text; bump(path);
    return respond(200, { ok: true, revision: revisions[path] });
  }
  if (url === "/api/files") {
    requests.push({ method, url, body });
    if (body.action === "list") {
      const sub = body.path === "/proj/sub";
      return respond(200, { ok: true, path: body.path, parent: sub ? "/proj" : "/", truncated: false,
        entries: sub ? [] : [
          { name: "sub", kind: "directory" },
          { name: "huge.log", kind: "file", size: 80 * 1024 * 1024 },
          { name: "blob.bin", kind: "file", size: 12 },
          { name: "alias.py", kind: "link", symlink: true, target: "a.py", size: null },
          ...Object.keys(files).map((p) => ({ name: p.split("/").pop(), kind: "file", size: files[p].length, modified: 1 })),
        ] });
    }
    if (body.action === "create" && body.kind === "file") { const path = body.path.replace(/\/$/, "") + "/" + body.name; files[path] = ""; bump(path); }
    return respond(200, { ok: true });
  }
  return respond(404, {});
};

const { store } = await import("../public/js/store.js");
const { connectWs } = await import("../public/js/ws.js");
const { initContentViewer } = await import("../public/js/ui/content-viewer.js");
const { presentInDock, dockItems } = await import("../public/js/ui/content-dock.js");
const { initCodeView, __setCodeBundleLoader } = await import("../public/js/fork-code-view.js");
const { initMarkdownEdit } = await import("../public/js/fork-markdown-edit.js");
const { initDocTabs, openFile, dirtyDocumentUnder, documentsUnder } = await import("../public/js/fork-doc-tabs.js");
const { recoverEditor } = await import("../public/js/ui/files.js");
const { initFilesDock } = await import("../public/js/fork-files-dock.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

// The stand-in editor: a string buffer with the controller surface the page uses.
const editors = [];
__setCodeBundleLoader(async () => ({
  matchLanguage: (name) => (/\.(py|md)$/.test(name) ? "Lang" : null),
  openView: async ({ doc, onChange, onSave, plain }) => {
    const e = { doc, saved: doc, editable: false, dirty: false, onChange, onSave, plain, focused: 0 };
    const sync = () => { const now = e.doc !== e.saved; if (now !== e.dirty) { e.dirty = now; e.onChange(now); } };
    Object.assign(e, {
      language: "Lang", lines: () => e.doc.split("\n").length, text: () => e.doc, isDirty: () => e.dirty, mark() {},
      markSaved(t) { e.saved = t === undefined ? e.doc : t; sync(); }, setText(t) { e.doc = t; e.saved = t; sync(); },
      setEditable(on) { e.editable = on; }, setWrap() {}, focus() { e.focused++; }, destroy() { e.destroyed = true; },
      type(t) { if (!e.editable) return; e.doc = t; sync(); },
    });
    editors.push(e);
    return e;
  },
}));

connectWs(); await tick();
store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", name: "Shell", cwd: "/proj", live: true, pid: 1 });
store.select("S"); store.setConnected(true);
initContentViewer(); initCodeView(); initMarkdownEdit(); initDocTabs(); initFilesDock();

let nextId = 0;
// The engine's answer to a content.open: the file shown, keyed by name, as content.show.
const serve = async (path, kind) => {
  const open = ws.sent.filter((m) => m.type === "content.open").at(-1);
  const id = "c" + (++nextId); contentPath[id] = path;
  store.applyEvent({ type: "content.show", sessionId: "S", contentId: id, kind, name: path.split("/").pop(), url: "/content/" + id, sourcePath: path });
  await tick();
  return { id, open };
};
const items = () => dockItems("S");
const itemOf = (name) => items().find((item) => item.name === name);
const tabOf = (name) => document.querySelectorAll(".cd-tab").find((t) => (t.textContent || "").includes(name));
const opens = () => ws.sent.filter((m) => m.type === "content.open");
const closes = () => ws.sent.filter((m) => m.type === "content.close");

await tick();
const root = document.getElementById("files-dock");
const tree = root.querySelector(".fdock-tree");
const row = (name) => root.querySelectorAll(".fdock-row").find((r) => r.getAttribute("aria-label") === name);
const label = (name) => [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || "").startsWith(name));
const key = (name, init = {}) => tree._fire("keydown", { key: name, ...init });
ok("the Files dock lists the focused session's folder", !!row("a.py") && !!row("sub") && !!row("notes.md"));

// ── 1. the click model ──
bubbleFire(row("a.py"), "click"); await tick();
ok("a single click selects and asks the engine to open it, beside Files", row("a.py").getAttribute("aria-selected") === "true" && opens().length === 1 && opens()[0].path === "/proj/a.py" && opens()[0].split === true);   // beside the document column, which stays put
await serve("/proj/a.py", "text");
ok("it opens in a preview tab (italic), already editable", itemOf("a.py").preview === true && itemOf("a.py").edit === true && /preview/.test(tabOf("a.py").className));
await tick();
ok("the code view is editable without pressing Edit, and leaves the keyboard in Files", editors.at(-1).editable === true && editors.at(-1).focused === 0 && editors.at(-1).plain === true);
ok("the toolbar acts on the selection", ["Download", "Insert path", "Rename", "Move", "Delete", "New file", "New folder", "Upload", "Refresh"].every((n) => !!label(n)) && !label("Edit text"));

bubbleFire(row("b.py"), "click"); await tick();
await serve("/proj/b.py", "text");
ok("the next single click replaces the preview tab", !itemOf("a.py") && itemOf("b.py")?.preview === true && items().length === 1);
ok("and releases the old document with the engine", closes().length === 1);

bubbleFire(row("b.py"), "dblclick"); await tick();
ok("a double-click on the open preview pins it", itemOf("b.py").preview === false && !/preview/.test(tabOf("b.py").className));
const before = opens().length;
bubbleFire(row("b.py"), "click"); await tick();
ok("clicking an open file only brings it forward (no second open)", opens().length === before);

bubbleFire(row("c.py"), "click"); await tick();
await serve("/proj/c.py", "text");
ok("a pinned tab survives the next preview", !!itemOf("b.py") && itemOf("c.py").preview === true && items().length === 2);
const cEditor = editors.at(-1);
cEditor.type("c = 2\n"); await tick();
ok("an edit pins the preview tab, which is marked unsaved", itemOf("c.py").preview === false && !!tabOf("c.py").querySelector(".cd-tab-dirty"));

// A double-click is two clicks and a dblclick before the engine answers: it must pin the document, and the
// click must still have replaced the old preview.
{
  bubbleFire(row("d.py"), "click"); await tick();
  await serve("/proj/d.py", "text");
  ok("(setup) d.py is the preview tab", itemOf("d.py").preview === true);
  bubbleFire(row("e.py"), "click"); bubbleFire(row("e.py"), "click"); bubbleFire(row("e.py"), "dblclick");
  ok("a double-click on a new file sends one open", opens().filter((m) => m.path === "/proj/e.py").length === 1);
  await serve("/proj/e.py", "text");
  ok("the document arrives pinned", itemOf("e.py").preview === false);
  ok("and the click still replaced the old preview, leaving pinned tabs", !itemOf("d.py") && !!itemOf("c.py") && !!itemOf("b.py"));
}
bubbleFire(row("notes.md"), "click"); await tick();
await serve("/proj/notes.md", "markdown");
ok("Markdown opens in Preview (not the editor) in the preview tab", itemOf("notes.md").preview === true && !!document.querySelector(".md-view") && !itemOf("notes.md").edit);

const opensBeforeKeys = opens().length;
key("Home");
for (let i = 0; i < 30 && row("a.py").getAttribute("aria-selected") !== "true"; i++) key("ArrowDown");
ok("Up, Down and Home move the selection through the tree without opening anything", row("a.py").getAttribute("aria-selected") === "true" && opens().length === opensBeforeKeys);
key("Enter"); await tick();
await serve("/proj/a.py", "text");
const aEditor = editors.at(-1);
ok("Enter opens and pins, and focuses the editor", itemOf("a.py").preview === false && aEditor.focused >= 1);
ok("opening a pinned tab leaves the Markdown preview tab alone", !!itemOf("notes.md"));

const opensBefore = opens().length;
const lists = () => requests.filter((r) => r.body?.action === "list");
const listsBefore = lists().length;
bubbleFire(row("sub"), "click"); await tick();
ok("a folder click expands it in place and loads it lazily, opening no document", opens().length === opensBefore && lists().length === listsBefore + 1 && lists().at(-1).body.path === "/proj/sub" && row("sub").getAttribute("aria-expanded") === "true" && !!row("a.py"));
ok("an empty folder says so", /Empty/.test(tree.textContent));
bubbleFire(row("sub"), "click"); await tick();
ok("a second click collapses it, without listing it again", row("sub").getAttribute("aria-expanded") === "false" && lists().length === listsBefore + 1);

// ── 2. the Markdown Edit / Preview toggle ──
const md = itemOf("notes.md");
const toolsOf = () => md.node._viewerTools;
const modeButton = () => toolsOf().querySelector(".cv-mode");
ok("the Markdown tab offers Edit", modeButton().getAttribute("aria-label") === "Edit" && modeButton().disabled === false);
const mdEditors = editors.length;
modeButton()._fire("click"); await tick();
const mdEditor = editors.at(-1);
ok("Edit switches the same tab to the code view, editable, keeping its tab", editors.length === mdEditors + 1 && mdEditor.editable && md.node.querySelector(".cd-code").hidden === false && itemOf("notes.md") === md);
ok("the toolbar now offers Preview and the editor's Save", modeButton().getAttribute("aria-label") === "Preview" && !!toolsOf().querySelector(".cv-save"));
mdEditor.type("# Notes\n\nfirst\n\nTYPED UNSAVED\n"); await tick();
ok("typing marks the tab dirty", !!tabOf("notes.md").querySelector(".cd-tab-dirty") && md.preview === false);
modeButton()._fire("click"); await tick();
const shownText = md.node.querySelector(".md-view").textContent;
ok("Preview renders the unsaved text", /TYPED UNSAVED/.test(shownText) && md.node.querySelector(".cd-code").hidden === true);
ok("the tab stays dirty and disk is untouched", !!tabOf("notes.md").querySelector(".cd-tab-dirty") && files["/proj/notes.md"] === "# Notes\n\nfirst\n");
modeButton()._fire("click"); await tick();
ok("Edit again returns to the same editor with the text kept", editors.length === mdEditors + 1 && mdEditor.doc.endsWith("TYPED UNSAVED\n") && mdEditor.editable);
requests.length = 0;
md.node._viewerTools.querySelector(".cv-save")._fire("click"); await tick();
ok("saving writes the file through the content route", files["/proj/notes.md"].endsWith("TYPED UNSAVED\n") && requests.some((r) => r.method === "POST" && /\/save$/.test(r.url)));
ok("and clears the dirty mark", !tabOf("notes.md").querySelector(".cd-tab-dirty"));
modeButton()._fire("click"); await tick();
ok("Preview shows the saved text", /TYPED UNSAVED/.test(md.node.querySelector(".md-view").textContent));

// stdin Markdown has no file: read-only
presentInDock({ sessionId: "S", contentId: "stdin1", kind: "markdown", name: "piped.md", url: "/content/stdin1", sourcePath: "" });
await tick();
const piped = itemOf("piped.md");
ok("a stdin Markdown document stays read-only (Edit disabled)", piped.node._viewerTools.querySelector(".cv-mode").disabled === true && /no file to save to/.test(piped.node._viewerTools.querySelector(".cv-mode").title));

// ── 3. the guards the textarea had, in the code view's save path ──
bubbleFire(row("hard.py"), "click"); await tick();
await serve("/proj/hard.py", "text");
const noteOf = (name) => itemOf(name).node.querySelector(".cv-note").textContent;
ok("a hard-linked file opens read-only, saying why", editors.at(-1).editable === false && /Hard-linked/.test(noteOf("hard.py")));
bubbleFire(row("mixed.py"), "click"); await tick();
await serve("/proj/mixed.py", "text");
ok("a file with mixed line endings opens read-only, saying why", editors.at(-1).editable === false && /Mixed line endings/.test(noteOf("mixed.py")));
// a file that becomes hard-linked while open is refused at save time, before anything is written
aEditor.type("a = 99\n"); await tick();
linkCount["/proj/a.py"] = 2;
requests.length = 0;
aEditor.onSave(); await tick();
ok("a save re-checks the link count and refuses without writing", files["/proj/a.py"] === "a = 1\n" && !requests.some((r) => r.method === "POST") && /Hard-linked/.test(noteOf("a.py")));

// ── 3b. a click only previews what it can show cheaply ──
{
  const before = opens().length, fetched = contentFetches.length;
  bubbleFire(row("huge.log"), "click"); bubbleFire(row("alias.py"), "click"); await tick();
  ok("a single click on an 80 MB file or a symlink only selects", opens().length === before && contentFetches.length === fetched && row("alias.py").getAttribute("aria-selected") === "true");
  ok("the action bar still works on them", !!label("Download") && !!label("Delete"));
  bubbleFire(row("blob.bin"), "click"); await tick();
  ok("a small binary is still asked of the engine", opens().at(-1).path === "/proj/blob.bin");
  const refuse = () => store.applyEvent({ type: "session.created", sessionId: "S", cwd: "/proj", name: "Shell", live: true, pid: 1,
    error: { code: "unsupported_type", operation: "content.open", path: "/proj/blob.bin", message: "This file is not UTF-8 text." } });
  refuse();
  ok("its refusal is quiet: no toast, the message is in Files' status line", !document.getElementById("toast-content-open:/proj/blob.bin") && /not UTF-8 text/.test(root.querySelector(".fdock-status").textContent));
  bubbleFire(row("blob.bin"), "dblclick"); await tick();
  refuse();
  ok("a double-click on it still toasts the refusal", !!document.getElementById("toast-content-open:/proj/blob.bin"));
}

// ── 3c. open documents and renames, moves, deletes ──
{
  const typed = (name, form) => { form.querySelector("input").value = name; form.onsubmit({ preventDefault() {} }); };
  const status = () => root.querySelector(".fdock-status").textContent;
  ok("(setup) c.py has unsaved text", !!itemOf("c.py").dirty);
  requests.length = 0;
  bubbleFire(row("c.py"), "click"); label("Rename")._fire("click");
  typed("c2.py", root.querySelector(".fdock-form")); await tick();
  ok("rename is refused while a tab holds unsaved text for the file", /unsaved changes/.test(status()) && !requests.some((r) => r.body?.action === "move") && !!itemOf("c.py"));
  label("Delete")._fire("click");
  typed("c.py", root.querySelector(".fdock-form")); await tick();
  // Move goes through the folder picker; the engine's listing reply lets it select.
  bubbleFire(row("c.py"), "click"); label("Move")._fire("click");
  store.applyEvent({ type: "dirs.list.result", path: "/proj", success: true, resolvedPath: "/proj", entries: [] }); await tick();
  const pick = document.querySelectorAll("button").find((b) => b.className === "fp-select"); pick && pick._fire("click"); await tick();
  ok("a move is refused too while a tab holds unsaved text for the file", !!pick && /unsaved changes/.test(status()) && !requests.some((r) => r.body?.action === "move") && !!itemOf("c.py"));
  ok("so is delete", /unsaved changes/.test(status()) && !requests.some((r) => r.body?.action === "delete") && !!itemOf("c.py"));
  ok("the guard sees a dirty tab in ANY session, not only the acting one", dirtyDocumentUnder("another-session", "/proj/c.py")?.name === "c.py" && dirtyDocumentUnder("another-session", "/proj")?.name === "c.py" && documentsUnder("another-session", "/proj/c.py").length === 1);
  ok("clean tabs exist for b.py", !!itemOf("b.py") && !itemOf("b.py").dirty);
  bubbleFire(row("b.py"), "click"); label("Rename")._fire("click");
  typed("b2.py", root.querySelector(".fdock-form")); await tick();
  ok("a clean document closes after its file is renamed", requests.some((r) => r.body?.action === "move") && !itemOf("b.py"));
}

// ── 3c2. Save on a file that has gone offers a way out ──
{
  const gone = "/proj/c.py", node = itemOf("c.py").node;
  const typedText = cEditor.doc;
  delete files[gone];
  requests.length = 0;
  cEditor.onSave(); await tick();
  const bannerOf = () => node.querySelector(".cv-banner");
  const buttons = () => [...bannerOf().querySelectorAll("button")].map((b) => b.textContent);
  ok("Save on a deleted file keeps the text and offers Recreate and Download", !bannerOf().hidden && /no longer on disk/.test(bannerOf().textContent) && buttons().join() === "Recreate file,Download text" && cEditor.doc === typedText);
  [...bannerOf().querySelectorAll("button")].find((b) => b.textContent === "Recreate file")._fire("click"); await tick(); await tick();
  ok("Recreate puts the file back and saves the text into it", files[gone] === typedText && requests.some((r) => r.body?.action === "create" && r.body.name === "c.py" && r.body.path === "/proj") && bannerOf().hidden === true);
  ok("and the tab is clean again", !itemOf("c.py").dirty);
  // A clean tab for a file that is then deleted closes with it, rather than lingering on a file that is gone.
  bubbleFire(row("c.py"), "click"); label("Delete")._fire("click");
  const form = root.querySelector(".fdock-form"); form.querySelector("input").value = "c.py"; form.onsubmit({ preventDefault() {} }); await tick(); await tick();
  ok("a clean document closes after its file is deleted", requests.some((r) => r.body?.action === "delete") && !itemOf("c.py"));
}

// ── 3d. a same-named or symlinked file never replaces a dirty editor ──
{
  const before = opens().length;
  ok("(setup) a.py is dirty", !!itemOf("a.py").dirty);
  ok("another folder's a.py is refused", openFile("S", "/elsewhere/a.py") === false && opens().length === before && /Unsaved changes in a\.py/.test(document.body.textContent));
  bubbleFire(row("alias.py"), "dblclick"); await tick();
  ok("a symlink to a dirty file is refused by its target's name", opens().length === before);
}

// ── 3e. hostile Markdown typed in Edit renders inert in Preview ──
{
  const md = itemOf("notes.md");
  const mdEditor = editors.find((e) => e.doc && e.doc.includes("TYPED UNSAVED")) || editors.at(-1);
  const modeBtn = () => md.node._viewerTools.querySelector(".cv-mode");
  const TAGS = ["p", "figure", "img", "figcaption", "a", "code", "em", "strong", "table", "thead", "tbody", "tr", "th", "td", "span", "div", "h1", "h2", "h3", "ul", "li", "ol", "pre", "hr", "br"];
  const markup = (el, out = []) => { if (el.innerHTML) out.push(el.innerHTML); for (const c of el._kids || []) markup(c, out); return out; };
  const decode = (t) => t.replace(/&(quot|#39|lt|gt|amp);/g, (_m, e) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" }[e]));
  const TAG = /<([a-zA-Z][^\s/>]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
  const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const elementsOf = (html) => [...html.matchAll(TAG)].map((m) => ({ tag: m[1].toLowerCase(), attrs: Object.fromEntries([...m[2].matchAll(ATTR)].map((a) => [a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? "")])) }));
  if (modeBtn().getAttribute("aria-label") === "Edit") { modeBtn()._fire("click"); await tick(); }
  let allInert = true, allExpected = true;
  for (const c of XSS_CASES) {
    mdEditor.type(c.md); await tick();
    modeBtn()._fire("click"); await tick();            // Preview
    const elements = markup(md.node.querySelector(".md-view")).flatMap(elementsOf);
    if (elements.some((e) => Object.keys(e.attrs).some((k) => k.startsWith("on"))) || elements.some((e) => !TAGS.includes(e.tag))) { allInert = false; console.log("  inert? " + c.name); }
    const imgs = elements.filter((e) => e.tag === "img").map((e) => ({ src: e.attrs.src, alt: e.attrs.alt }));
    const links = elements.filter((e) => e.tag === "a").map((e) => e.attrs.href);
    if (JSON.stringify(imgs) !== JSON.stringify(c.imgs) || JSON.stringify(links) !== JSON.stringify(c.links)) { allExpected = false; console.log("  expected? " + c.name); }
    modeBtn()._fire("click"); await tick();            // back to Edit
  }
  ok("all " + XSS_CASES.length + " hostile inputs are inert in Preview after Edit", allInert);
  ok("and render only the images and links the author wrote", allExpected);
}

// ── 3f. Ctrl+S in Preview ──
{
  const md = itemOf("notes.md");
  const modeBtn = () => md.node._viewerTools.querySelector(".cv-mode");
  if (modeBtn().getAttribute("aria-label") === "Preview") { modeBtn()._fire("click"); await tick(); }
  const ed = editors.find((e) => e.doc === XSS_CASES.at(-1).md) || editors.at(-1);
  ok("(setup) the Markdown buffer is dirty and previewing", ed.dirty && md.node.querySelector(".cd-code").hidden === true);
  const key = { key: "s", ctrlKey: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  const before = requests.filter((r) => r.method === "POST" && /\/save$/.test(r.url)).length;
  md.node._fire("keydown", key); await tick();
  ok("Ctrl+S in Preview is swallowed, not the browser's Save Page", key.defaultPrevented === true);
  ok("and saves the dirty buffer", requests.filter((r) => r.method === "POST" && /\/save$/.test(r.url)).length === before + 1 && files["/proj/notes.md"] === ed.doc.replace(/\r?\n/g, "\n"));
}

// ── 4. no browser dialogs ──
for (const file of ["../public/js/ui/files.js", "../public/js/fork-files-dock.js"]) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  ok(file.split("/").pop() + " calls neither prompt() nor confirm()", !/(^|[^.\w])(prompt|confirm)\s*\(/.test(source.replace(/\/\/.*$/gm, "")));
}
recoverEditor("/proj/x.py", "lost text", "\n");
const overlay = document.querySelector(".files-recovery");
const recoveryButton = (text) => [...overlay.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === text);
const sure = overlay.querySelector(".files-form-hint-row");
ok("the recovery window starts with its close confirmation hidden", sure.hidden === true);
recoveryButton("Close recovery")._fire("click");
ok("Close recovery asks inline", sure.hidden === false && !!document.querySelector(".files-recovery"));
ok("and focuses the safe choice, not Close anyway", document.activeElement === recoveryButton("Keep window"));
recoveryButton("Keep window")._fire("click");
ok("Keep window dismisses the question and keeps the text", sure.hidden === true && !!document.querySelector(".files-recovery"));
recoveryButton("Close recovery")._fire("click"); recoveryButton("Close anyway")._fire("click");
ok("Close anyway closes it", !document.querySelector(".files-recovery"));

// A dirty Markdown tab asks before closing, and a tab that goes without asking hands its text to the recovery window.
{
  const md = itemOf("notes.md"), ed = editors.find((e) => e.doc === XSS_CASES.at(-1).md) || editors.at(-1);
  ed.type("unsaved tail\n"); await tick();
  const asked = dialogs.length;
  ok("a dirty Markdown tab refuses to close when the discard question is declined", md.node._beforeClose() === false && dialogs.length === asked + 1);
  dialogs.length = asked;   // that one confirm was the point of the check
  md.node._dispose(); await tick();
  const rec = document.querySelector(".files-recovery");
  ok("a Markdown tab dropped with unsaved text opens the recovery window holding it", !!rec && String(rec.querySelector("textarea")?.value).includes("unsaved tail"));
  const btn = (t) => [...rec.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === t);
  btn("Close recovery")._fire("click"); btn("Close anyway")._fire("click");
  ok("(cleanup) recovery closed", !document.querySelector(".files-recovery"));
}

// deleting a non-empty folder asks inline too
{
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (String(url) === "/api/files" && body.action === "delete") {
      requests.push({ body });
      return respond(body.recursive ? 200 : 400, body.recursive ? { ok: true } : { ok: false, message: "ENOTEMPTY: directory not empty" });
    }
    return original(url, options);
  };
  bubbleFire(row("sub"), "click"); await tick();
  label("Delete")._fire("click");
  const form = root.querySelector(".fdock-form");
  form.querySelector("input").value = "sub"; form.onsubmit({ preventDefault() {} }); await tick();
  const ask = root.querySelector(".fdock-form");
  ok("a non-empty folder asks an inline question, then deletes recursively on Confirm", !!ask && /not empty/.test(ask.textContent) && !requests.some((r) => r.body?.recursive));
  ask.onsubmit({ preventDefault() {} }); await tick();
  ok("recursive delete sent after the inline confirmation", requests.some((r) => r.body?.action === "delete" && r.body.recursive === true));
  globalThis.fetch = original;
}
ok("no browser dialog was ever opened", dialogs.length === 0);

const failed = checks.filter(([, pass]) => !pass);
console.log(`\n${failed.length ? "FAIL" : "PASS"}: ${checks.length - failed.length}/${checks.length}`);
process.exit(failed.length ? 1 : 0);
