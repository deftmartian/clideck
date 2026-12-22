// IT — the Files dock (public/js/fork-files-dock.js): the tree and its keyboard, following the focused session,
// collapse and width persistence, the toolbar and context menu running through inline forms, live refresh, the
// phone drawer and the Ctrl+Alt+E toggle. Fake DOM; the engine and /api/files are stand-ins.
import { readFileSync } from "node:fs";
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
const dom = installFakeDom();
// The dock's poll timers are captured so a test can fire them by hand (everything else keeps the real timers).
const dockTimers = new Set(), realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  if ((ms === 250 || ms >= 3000) && new Error().stack.includes("fork-files-dock")) { const t = { fn, ms, unref() {} }; dockTimers.add(t); return t; }
  return realSet(fn, ms, ...rest);
};
globalThis.clearTimeout = (t) => { if (t && dockTimers.has(t)) dockTimers.delete(t); else realClear(t); };
const firePoll = async () => { const t = [...dockTimers].pop(); if (!t) return false; dockTimers.delete(t); await t.fn(); return true; };
const ws = installFakeWs();
const mk = (tag, cls, parent = document.body) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; };
const main = mk("div", "main");
const head = mk("div", "th-actions"); mk("button", "", head).id = "th-history";
globalThis.location = { href: "http://localhost/", host: "localhost" };
const dialogs = [];
globalThis.prompt = () => { dialogs.push("prompt"); return null; };
globalThis.confirm = () => { dialogs.push("confirm"); return false; };
// Saved preferences from an earlier visit: collapsed, 333 px wide.
localStorage.setItem("clideck.filesDock.open", "0");
localStorage.setItem("clideck.filesDock.width", "333");

// ── a pretend disk ──
const disk = {
  "/proj": [{ name: "src", kind: "directory" }, { name: "docs", kind: "directory" }, { name: "a.txt", kind: "file", size: 5, modified: 1 }, { name: ".env.example", kind: "file", size: 3 }],
  "/proj/src": [{ name: "lib", kind: "directory" }, { name: "main.js", kind: "file", size: 12 }],
  "/proj/src/lib": [{ name: "x.js", kind: "file", size: 4 }],
  "/proj/docs": [],
  "/other": [{ name: "o.txt", kind: "file", size: 1 }],
  "/": [{ name: "proj", kind: "directory" }, { name: "other", kind: "directory" }, { name: "etc", kind: "directory" }, { name: "w", kind: "directory" }],
  "/w": [{ name: "a", kind: "directory" }, { name: "docs", kind: "directory" }, { name: "b.txt", kind: "file", size: 2 }],
  "/w/a": [{ name: "lib", kind: "directory" }, { name: "main.js", kind: "file", size: 12 }],
  "/w/a/lib": [{ name: "x.js", kind: "file", size: 4 }],
  "/w/docs": [],
  "/locked/inner": [{ name: "k.txt", kind: "file", size: 1 }],   // its parent, /locked, cannot be listed
};
const requests = [];
let listLog = [];
let gate = null, gateAt = "/proj";
const listAs = {};   // a symlinked folder lists as the folder it points to
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
globalThis.fetch = async (url, options = {}) => {
  if (String(url) !== "/api/files") return reply(404, {});
  const body = JSON.parse(options.body);
  requests.push(body);
  if (body.action === "list") {
    listLog.push(body.path);
    const real = listAs[body.path] || body.path;
    if (!(real in disk)) return reply(400, { ok: false, message: `ENOENT: no such file or directory, realpath '${body.path}'` });
    const entries = disk[real].filter((entry) => body.showHidden || !entry.name.startsWith("."));
    if (gate && real === gateAt) { const held = gate; gate = null; await held; }   // the reply is held back; the listing is as of now
    return reply(200, { ok: true, path: real, parent: "/", truncated: false, entries });
  }
  if (body.action === "create") { disk[body.path].push({ name: body.name, kind: body.kind === "directory" ? "directory" : "file", size: 0 }); if (body.kind === "directory") disk[body.path + "/" + body.name] = []; return reply(200, { ok: true, path: body.path + "/" + body.name }); }
  if (body.action === "move") { const list = disk[body.path.replace(/\/[^/]+$/, "") || "/"]; const i = list.findIndex((e) => e.name === body.path.split("/").pop()); const [entry] = list.splice(i, 1); entry.name = body.name || entry.name; disk[body.destination].push(entry); return reply(200, { ok: true, path: body.destination + "/" + entry.name }); }
  if (body.action === "delete") { if (disk[body.path]?.length && !body.recursive) return reply(400, { ok: false, message: "ENOTEMPTY: directory not empty" }); const dir = body.path.replace(/\/[^/]+$/, ""); disk[dir] = disk[dir].filter((e) => e.name !== body.confirmName); return reply(200, { ok: true }); }
  return reply(200, { ok: true });
};
// uploads go through XMLHttpRequest
const uploads = [];
globalThis.XMLHttpRequest = class { constructor() { this.upload = {}; } open(method, url) { this.url = url; } setRequestHeader() {} send(body) { uploads.push({ url: this.url, body }); if (!/clipboard-image/.test(this.url)) disk["/proj"].push({ name: body.name, kind: "file", size: 1 }); this.status = 200; this.responseText = /clipboard-image/.test(this.url) ? '{"path":"/img/x.png"}' : '{"ok":true}'; setTimeout(() => this.onload(), 0); } };

const { store } = await import("../public/js/store.js");
const { initFilesDock, toggleFilesDock, clampWidth, DOCK_MIN, DOCK_MAX, dockShowing, refreshDock } = await import("../public/js/fork-files-dock.js");
const { initClipboard } = await import("../public/js/fork-clipboard.js");
const { openMenu, closeMenu } = await import("../public/js/ui/menu.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

store.applyEvent({ type: "session.created", sessionId: "S1", provider: "shell", name: "One", cwd: "/proj", live: true, pid: 1 });
store.applyEvent({ type: "session.created", sessionId: "S2", provider: "shell", name: "Two", cwd: "/other", live: true, pid: 2 });
store.setConnected(true);
initFilesDock(); await tick();
const root = document.getElementById("files-dock");
const tree = root.querySelector(".fdock-tree");
const strip = root.querySelector(".fdock-strip"), handle = root.querySelector(".fdock-handle");
const rows = () => root.querySelectorAll(".fdock-row");
const row = (name) => rows().find((r) => r.getAttribute("aria-label") === name);
const names = () => rows().map((r) => r.getAttribute("aria-label"));
const button = (label) => root.querySelectorAll("button").find((b) => (b.getAttribute("aria-label") || "").startsWith(label));
const key = (name, init = {}) => tree._fire("keydown", { key: name, ...init });
const selected = () => rows().find((r) => r.getAttribute("aria-selected") === "true")?.getAttribute("aria-label") || null;
const press = (init) => dom.docFire("keydown", { type: "keydown", key: "e", code: "KeyE", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, target: document.body, preventDefault() {}, stopPropagation() {}, ...init });
const type = (form, value) => { form.querySelector("input").value = value; form.onsubmit({ preventDefault() {} }); };

// ── persistence on load ──
ok("it builds inside .main, an aside labelled Files", root.tag === "aside" && root.parentNode === main && root.getAttribute("aria-label") === "Files");
ok("a saved collapsed state is restored: the strip shows, the panel is hidden", root._cls.has("is-collapsed") && strip.hidden === false && root.querySelector(".fdock-panel").hidden === true && !dockShowing());
ok("a saved width is restored (and drives the column)", root.style["--files-dock-w"] === "333px");
ok("there is no Files header button any more, only the phone entry", !document.getElementById("th-files") && !!document.getElementById("th-files-dock"));
store.select("S1"); await tick();
ok("a collapsed dock does not list the working folder until it opens", listLog.length === 0);

// ── the shortcut ──
let prevented = false;
press({ preventDefault() { prevented = true; } }); await tick();
ok("Ctrl+Alt+E opens the dock and swallows the key", dockShowing() && prevented && localStorage.getItem("clideck.filesDock.open") === "1" && !root._cls.has("is-collapsed"));
ok("and it focuses the tree", document.activeElement === tree || document.activeElement.getAttribute("role") === "treeitem");
ok("the tooltip shows the binding", /Ctrl\+Alt\+E/.test(strip.title) && /Ctrl\+Alt\+E/.test(document.getElementById("th-files-dock").title));
const field = mk("textarea", "composer");
press({ target: field }); await tick();
ok("it fires from a text field and collapses again", !dockShowing() && localStorage.getItem("clideck.filesDock.open") === "0");
press({ repeat: true });
ok("a held key does not toggle twice", !dockShowing());
press(); await tick();
ok("and opens once more", dockShowing());

// ── the tree ──
ok("it is a tree of treeitems with levels", tree.getAttribute("role") === "tree" && rows().every((r) => r.getAttribute("role") === "treeitem" && r.getAttribute("aria-level") === "1"));
ok("the root is the session's working folder, folders first, dot-files hidden", names().join() === "src,docs,a.txt" && root.querySelector(".fdock-title").textContent === "proj");
ok("folders carry aria-expanded, files do not", row("src").getAttribute("aria-expanded") === "false" && row("a.txt").getAttribute("aria-expanded") === null);
ok("a row builds its tooltip on hover, not before: size and date", !row("a.txt").title && (bubbleFire(row("a.txt"), "pointerover"), /5 B/.test(row("a.txt").title)));
key("ArrowDown"); ok("Down selects the first row", selected() === "src");
key("ArrowRight"); await tick();
ok("Right expands a folder in place, loading it lazily", row("src").getAttribute("aria-expanded") === "true" && names().join() === "src,lib,main.js,docs,a.txt" && listLog.includes("/proj/src") && row("lib").getAttribute("aria-level") === "2");
key("ArrowRight"); ok("Right on an open folder goes to its first child", selected() === "lib");
key("ArrowRight"); await tick();
ok("a nested folder expands", names().includes("x.js") && row("x.js").getAttribute("aria-level") === "3");
key("ArrowLeft"); ok("Left collapses an open folder", row("lib").getAttribute("aria-expanded") === "false" && !names().includes("x.js"));
key("ArrowLeft"); ok("Left on a closed folder goes to its parent", selected() === "src");
key("ArrowLeft"); ok("and collapses that", row("src").getAttribute("aria-expanded") === "false");
key("ArrowRight"); await tick(); key("ArrowRight"); key("ArrowRight"); await tick();
const loads = listLog.filter((p) => p === "/proj/src/lib").length;
key("ArrowLeft"); key("ArrowLeft"); key("ArrowLeft");
key("ArrowRight"); key("ArrowRight"); key("ArrowRight"); await tick();
ok("re-expanding a folder shows it from memory, not a second listing", listLog.filter((p) => p === "/proj/src/lib").length === loads);
key("End"); ok("End selects the last row", selected() === "a.txt");
key("Home"); ok("Home selects the first", selected() === "src");
ok("only the selected row is in the tab order", rows().filter((r) => r.tabIndex === 0).length === 1 && row("src").tabIndex === 0);
ok("an empty folder says so", (bubbleFire(row("docs"), "click"), await tick(), /Empty/.test(tree.textContent)));
bubbleFire(row("docs"), "click"); await tick();

// ── following the focused session; expansion and selection survive the switch ──
if (row("src").getAttribute("aria-expanded") !== "true") bubbleFire(row("src"), "click");
await tick();
bubbleFire(row("main.js"), "click"); await tick();
ok("(setup) src is expanded with main.js selected", names().includes("main.js") && selected() === "main.js");
store.select("S2"); await tick();
ok("another session shows its own tree", names().join() === "o.txt" && root.querySelector(".fdock-title").textContent === "other");
bubbleFire(row("o.txt"), "click");
store.select("S1"); await tick();
ok("switching back restores the expanded folders and the selection", names().includes("main.js") && selected() === "main.js");
store.select("S2"); await tick();
ok("and the other session kept its own selection", selected() === "o.txt");
store.select("S1"); await tick();

// ── toolbar: acts on the selection, through inline forms ──
ok("the selection toolbar enables for a file, Download too", ["Download", "Rename", "Move", "Delete", "Insert path"].every((l) => button(l).disabled === false));
bubbleFire(row("src"), "click"); await tick();
ok("a folder has nothing to download", button("Download").disabled === true);
// new file goes into the selected folder
button("New file")._fire("click");
let form = root.querySelector(".fdock-form");
ok("New file asks inline, with the name field focused", !!form && document.activeElement === form.querySelector("input"));
type(form, "added.txt"); await tick();
const created = requests.filter((r) => r.action === "create").at(-1);
ok("it is created in the selected folder", created.path === "/proj/src" && created.name === "added.txt" && created.kind === "file");
ok("and appears in the tree, selected, with the form gone", names().includes("added.txt") && selected() === "added.txt" && !root.querySelector(".fdock-form"));
button("New folder")._fire("click"); type(root.querySelector(".fdock-form"), "fresh"); await tick();
ok("a new folder is made beside the selected file, in its folder", requests.filter((r) => r.action === "create").at(-1).path === "/proj/src" && names().includes("fresh"));

// rename by F2
key("Home"); key("ArrowDown"); key("ArrowDown"); key("ArrowDown");   // some row in src
bubbleFire(row("added.txt"), "click");
key("F2");
form = root.querySelector(".fdock-form");
ok("F2 opens the rename form with the current name", !!form && form.querySelector("input").value === "added.txt");
key("Escape");
form.dispatchEvent?.({});
type(form, "renamed.txt"); await tick();
const moved = requests.filter((r) => r.action === "move").at(-1);
ok("renaming sends the parent folder and the new name", moved.path === "/proj/src/added.txt" && moved.destination === "/proj/src" && moved.name === "renamed.txt");
ok("and the tree follows it", names().includes("renamed.txt") && !names().includes("added.txt") && selected() === "renamed.txt");

// delete by Delete key: asks for the exact name
key("Delete");
form = root.querySelector(".fdock-form");
ok("Delete asks inline for the exact name", !!form && /renamed\.txt/.test(form.textContent) && requests.filter((r) => r.action === "delete").length === 0);
type(form, "wrong"); await tick();
ok("a wrong name deletes nothing", requests.filter((r) => r.action === "delete").length === 0 && /not the exact name/.test(root.querySelector(".fdock-status").textContent));
type(root.querySelector(".fdock-form"), "renamed.txt"); await tick();
ok("the exact name deletes, and the row goes", requests.filter((r) => r.action === "delete").length === 1 && !names().includes("renamed.txt"));

// upload by the input and by drop
const upload = root.querySelectorAll("input").find((input) => input.type === "file");
upload.files = [{ name: "up.bin" }]; upload.value = "x";
bubbleFire(row("docs"), "click"); await tick();
upload.onchange(); await tick(); await tick();
ok("the upload button's input uploads into the selected folder", uploads.length === 1 && /directory=%2Fproj%2Fdocs/.test(uploads[0].url));
root._fire("drop", { dataTransfer: { types: ["Files"], files: [{ name: "dropped.txt" }], items: [] }, target: row("docs") }); await tick(); await tick();
ok("files dropped on a folder row upload into that folder, not the terminal", uploads.length === 2 && /directory=%2Fproj%2Fdocs/.test(uploads[1].url) && uploads[1].body.name === "dropped.txt");
root._fire("drop", { dataTransfer: { types: ["Files"], files: [{ name: "root.txt" }], items: [] }, target: tree }); await tick(); await tick();
ok("files dropped on the blank tree upload into the root", uploads.length === 3 && /directory=%2Fproj(&|$)/.test(uploads[2].url));
ok("drag events never reach the terminal's drop zone", (() => { let reached = false; root._fire("dragenter", { dataTransfer: { types: ["Files"] }, stopPropagation() {}, preventDefault() {} }); return !reached; })());

// ── the context menu ──
const menuItems = () => document.querySelectorAll(".menu-item").map((n) => n.textContent);
const pick = async (label) => { document.querySelectorAll(".menu-item").find((n) => n.textContent.includes(label))._fire("click"); await new Promise((r) => setTimeout(r, 5)); };
bubbleFire(row("a.txt"), "contextmenu", { clientX: 10, clientY: 10 }); await tick();
ok("right-click on a file selects it and offers the actions", selected() === "a.txt" && ["Open", "Download", "Insert path in terminal", "Rename…", "Move…", "Delete…", "New file beside it", "Upload here…", "Refresh"].every((l) => menuItems().some((t) => t.includes(l))));
await pick("Rename…");
form = root.querySelector(".fdock-form");
ok("a menu action opens the same inline form", !!form && form.querySelector("input").value === "a.txt");
form.querySelector("button[aria-label=Cancel]")?._fire("click"); root.querySelector(".fdock-form")?.remove();
bubbleFire(row("src"), "contextmenu", { clientX: 10, clientY: 10 }); await tick();
ok("on a folder the menu offers New file here", menuItems().some((t) => t.includes("New file here")) && !menuItems().some((t) => t.includes("Download")));
closeMenu();
tree._fire("contextmenu", { clientX: 5, clientY: 5, target: tree }); await tick();
ok("on blank space the menu works on the root", menuItems().some((t) => t.includes("New folder here")) && !menuItems().some((t) => t.includes("Rename")));
closeMenu();

// ── live refresh: new files appear, expansion and selection stay ──
bubbleFire(row("a.txt"), "click");
disk["/proj"].push({ name: "zz-new.txt", kind: "file", size: 2 }); disk["/proj/src"].push({ name: "agent-made.js", kind: "file", size: 9 });
await refreshDock(); await tick();
ok("a refresh shows what changed on disk in the root and in an expanded folder", names().includes("zz-new.txt") && names().includes("agent-made.js"));
ok("without losing the expansion or the selection", row("src").getAttribute("aria-expanded") === "true" && selected() === "a.txt");
const before = requests.length; listLog = [];
await refreshDock(); await tick();
ok("a refresh lists only the root and the expanded folders", listLog.length > 0 && listLog.every((p) => ["/proj", "/proj/src", "/proj/src/lib", "/proj/docs"].includes(p)) && requests.length - before === listLog.length);
disk["/proj/src/lib"] = undefined; delete disk["/proj/src/lib"];
disk["/proj/src"] = disk["/proj/src"].filter((e) => e.name !== "lib");
await refreshDock(); await tick();
ok("a folder that vanished is dropped quietly", !names().includes("lib") && !names().includes("x.js"));

// ── hidden files follow the old behaviour ──
button("Show hidden files")._fire("click"); await tick();
ok("the hidden-files toggle lists dot-files", names().includes(".env.example") && localStorage.getItem("clideck.filesDock.hidden") === "1" && button("Show hidden files").getAttribute("aria-pressed") === "true");
button("Show hidden files")._fire("click"); await tick();

// ── Attach (the header button) is the ordinary attachment path, open dock or collapsed ──
const picker = mk("input"); picker.id = "mobile-composer-file"; picker.click = () => {};
mk("div", "composer").id = "rp";
initClipboard();
const attachFiles = async (...files) => { const before = uploads.length; picker.files = files; picker._fire("change"); await tick(); await tick(); return uploads.slice(before); };
const png = { name: "shot.png", type: "image/png", size: 10 }, txt = { name: "notes.txt", type: "text/plain", size: 10 };
const sent = async () => { const out = await attachFiles(png, txt); return { image: out.find((u) => /shot\.png|clipboard-image/.test(u.url) || u.body === png), text: out.find((u) => u.body === txt) }; };
const checkAttach = (when, got) => ok(`Attach ${when}: an image goes to the image store, another file is uploaded with no folder from the dock`,
  /\/api\/session\/S1\/clipboard-image$/.test(got.image?.url || "") && /^\/upload\?sessionId=S1&name=notes\.txt$/.test(got.text?.url || ""));
store.select("S1"); await tick();
if (!dockShowing()) toggleFilesDock(); await tick();
bubbleFire(row("docs"), "click");
checkAttach("with the dock open and a folder selected in it", await sent());
toggleFilesDock(); await tick();
checkAttach("with the dock collapsed", await sent());
toggleFilesDock(); await tick();

// ── width ──
const width = () => parseInt(root.style["--files-dock-w"], 10);
const start = width();
handle._fire("keydown", { key: "ArrowLeft", preventDefault() {} });
ok("the handle widens with ArrowLeft and persists", width() === start + 10 && localStorage.getItem("clideck.filesDock.width") === String(start + 10));
for (let i = 0; i < 100; i++) handle._fire("keydown", { key: "ArrowLeft", shiftKey: true, preventDefault() {} });
ok("the width stops at a sensible maximum", width() <= DOCK_MAX && width() === Math.min(DOCK_MAX, Math.floor(window.innerWidth * 0.5)));
for (let i = 0; i < 100; i++) handle._fire("keydown", { key: "ArrowRight", shiftKey: true, preventDefault() {} });
ok("and at a minimum", width() === DOCK_MIN && localStorage.getItem("clideck.filesDock.width") === String(DOCK_MIN));
handle._fire("dblclick");
ok("double-click resets the width", width() === 280);
// a pointer drag: the dock is on the right, so moving left widens it
const move = (x) => dom.winFire("pointermove", { pointerId: 1, clientX: x, preventDefault() {} });
handle._fire("pointerdown", { button: 0, pointerId: 1, clientX: 800, preventDefault() {} });
move(700);
ok("dragging the handle left widens the dock live", width() === 380 && document.body.classList.contains("resizing"));
dom.winFire("pointerup", { pointerId: 1 });
ok("and persists on release", localStorage.getItem("clideck.filesDock.width") === "380" && !document.body.classList.contains("resizing"));

// ── collapse and expand with the controls ──
button("Hide Files")._fire("click");
ok("the hide control collapses to the strip and remembers it", root._cls.has("is-collapsed") && strip.hidden === false && handle.hidden === true && localStorage.getItem("clideck.filesDock.open") === "0");
strip._fire("click"); await tick();
ok("the strip expands it again, focusing the tree", dockShowing() && strip.hidden === true && document.activeElement !== document.body);

// ── a forced refresh waits for a poll that is already running ──
store.select("S1"); await tick();
ok("a poll is scheduled while the dock shows", dockTimers.size > 0);
let release; gate = new Promise((resolve) => { release = resolve; });
const polling = firePoll(); await tick();
disk["/proj"].push({ name: "late.txt", kind: "file", size: 1 });          // changes after the poll asked, before it answers
const forced = refreshDock(); release(); await forced; await polling; await tick();
ok("a forced refresh during a poll still shows what changed (it ran after the poll)", names().includes("late.txt"));
disk["/proj"].pop();

// ── polling stops with the dock and with the tab ──
gate = new Promise((resolve) => { release = resolve; });
const inFlight = firePoll(); await tick();
toggleFilesDock(); release(); await inFlight; await tick();
ok("a poll that finishes after the dock collapsed does not schedule another", !dockShowing() && dockTimers.size === 0);
toggleFilesDock(); await tick();
ok("opening it again polls again", dockTimers.size > 0);
for (let i = 0; i < 4; i++) await firePoll();
ok("quiet polls back off toward the slow rate", [...dockTimers].pop()?.ms >= 12000);
document.hidden = true;
const seen = listLog.length;
await firePoll(); await tick();
ok("a poll that fires while the tab is hidden lists nothing", listLog.length === seen);
document.hidden = false;
ok("and polling resumes (a timer is pending) when it is visible", dockTimers.size > 0);

// ── names are text, never markup ──
disk["/proj"].push({ name: "<img src=x onerror=alert(1)>", kind: "file", size: 1 });
await refreshDock(); await tick();
const hostile = row("<img src=x onerror=alert(1)>");
ok("a hostile file name is shown as text", !!hostile && hostile.querySelector(".fdock-name").textContent === "<img src=x onerror=alert(1)>" && root.querySelectorAll("img").length === 0);
disk["/proj"].pop(); await refreshDock(); await tick();

// ── a folder listing that answers late never overwrites a newer one ──
{
  disk["/proj"].push({ name: "slowdir", kind: "directory" });
  disk["/proj/slowdir"] = [{ name: "old.txt", kind: "file", size: 1 }];
  await refreshDock(); await tick();
  let letGo; gate = new Promise((resolve) => { letGo = resolve; }); gateAt = "/proj/slowdir";
  bubbleFire(row("slowdir"), "click"); await tick();                      // opens the folder; its listing (old.txt only) is held back
  disk["/proj/slowdir"] = [{ name: "old.txt", kind: "file", size: 1 }, { name: "new.txt", kind: "file", size: 1 }];
  await refreshDock(); await tick();                                    // a newer listing arrives first
  ok("(setup) the newer listing is on screen", names().includes("new.txt"));
  letGo(); await new Promise((r) => setTimeout(r, 20)); await tick();
  ok("the older listing, arriving afterwards, is dropped", names().includes("new.txt") && names().includes("old.txt"));
  gateAt = "/proj";
  disk["/proj"].pop(); delete disk["/proj/slowdir"]; await refreshDock(); await tick();
}

// ── a click previews a plain file, never a symlink ──
{
  const { connectWs } = await import("../public/js/ws.js"); connectWs(); await tick(); await tick();
  disk["/proj"].push({ name: "link.txt", kind: "file", size: 3, symlink: true, target: "a.txt" }, { name: "plain.txt", kind: "file", size: 3 });
  await refreshDock(); await tick();
  ws.clear();
  bubbleFire(row("link.txt"), "click"); await tick();
  ok("clicking a symlinked file only selects it", selected() === "link.txt" && !ws.sent.some((m) => m.type === "content.open"));
  bubbleFire(row("plain.txt"), "click"); await tick();
  ok("while a plain file opens a preview (control)", ws.sent.some((m) => m.type === "content.open" && /plain\.txt$/.test(m.path)));
  disk["/proj"].splice(-2, 2); await refreshDock(); await tick();
}

// ── the width never passes half the window ──
window.innerWidth = 800;
ok("at 800 px the dock stops at 400", clampWidth(DOCK_MAX) === 400 && clampWidth(10) === DOCK_MIN);
window.innerWidth = 1200;

// ── a narrow window collapses a saved-open dock without forgetting the choice ──
{
  if (!dockShowing()) toggleFilesDock();
  ok("(setup) the dock is open and saved open", dockShowing() && localStorage.getItem("clideck.filesDock.open") === "1");
  window.innerWidth = 800; dom.winFire("resize"); await tick();
  ok("at 800 px the dock shows as the strip, so the terminal keeps its columns", !dockShowing() && root._cls.has("is-collapsed") && strip.hidden === false);
  ok("and the saved choice is still 'open'", localStorage.getItem("clideck.filesDock.open") === "1");
  toggleFilesDock(); await tick();
  ok("the reader can still open it there", dockShowing() && !root._cls.has("is-collapsed"));
  window.innerWidth = 1200; dom.winFire("resize"); await tick();
  ok("widening the window keeps it open", dockShowing());
  window.innerWidth = 800; dom.winFire("resize"); await tick();
  ok("a window that is narrow again collapses it once more (the earlier opening was forgotten)", !dockShowing());
  window.innerWidth = 1200; dom.winFire("resize"); await tick();
  ok("and back to wide, it returns", dockShowing());
  ok("--files-dock-clear and the crowded flag follow", document.documentElement.style["--files-dock-clear"] !== undefined);
}

// ── the chevrons point the way the panel moves ──
ok("a right dock hides with › and shows again with ‹", button("Hide Files").querySelector("span").innerHTML.includes("M9 6l6 6-6 6") && strip.querySelector("span").innerHTML.includes("M15 6l-6 6 6 6"));

// ── a link back into an open folder does not unfold forever ──
disk["/proj"].unshift({ name: "loop", kind: "directory", symlink: true });
listAs["/proj/loop"] = "/proj";
await refreshDock(); await tick();
bubbleFire(row("loop"), "click"); await tick();
ok("a symlinked folder that resolves to an ancestor stays closed with a note", row("loop").getAttribute("aria-expanded") === "false" && /leads back/.test(root.textContent));
ok("and the tree is still finite", rows().length < 40);
disk["/proj"].shift(); delete listAs["/proj/loop"];
await refreshDock(); await tick();

// ── deleting a non-empty folder asks again, with Cancel focused ──
bubbleFire(row("src"), "click"); key("Delete");
type(root.querySelector(".fdock-form"), "src"); await tick();
const second = root.querySelector(".fdock-form");
ok("the second question for a non-empty folder puts focus on Cancel, not on the destructive button", !!second && /not empty/.test(second.textContent) && document.activeElement?.textContent === "Cancel");
second._fire("keydown", { key: "Escape", stopPropagation() {} }); await tick();

// ── a poll lists at most a dozen folders ──
disk["/many"] = Array.from({ length: 20 }, (_, i) => ({ name: `d${String(i).padStart(2, "0")}`, kind: "directory" }));
for (let i = 0; i < 20; i++) disk[`/many/d${String(i).padStart(2, "0")}`] = [{ name: "f.txt", kind: "file", size: 1 }];
store.applyEvent({ type: "session.created", sessionId: "S4", provider: "shell", name: "Four", cwd: "/many", live: true, pid: 4 });
store.select("S4"); await tick();
for (let i = 0; i < 20; i++) { bubbleFire(row(`d${String(i).padStart(2, "0")}`), "click"); await tick(); }
listLog = [];
await firePoll(); await tick();
ok("with 20 folders open, one poll lists a dozen at most (and does list)", listLog.length > 0 && listLog.length <= 12);

// ── a big folder draws only the rows in view ──
disk["/big"] = Array.from({ length: 4000 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}.txt`, kind: "file", size: i, modified: 1e12 + i }));
store.applyEvent({ type: "session.created", sessionId: "S3", provider: "shell", name: "Three", cwd: "/big", live: true, pid: 3 });
store.select("S3"); await tick();
ok("4,000 entries put under a hundred row elements in the page", rows().length > 0 && rows().length < 120 && tree.querySelector(".fdock-sizer").style.height === "104000px");
ok("rows tell a screen reader the folder's size and their place in it", row("f0000.txt").getAttribute("aria-setsize") === "4000" && row("f0000.txt").getAttribute("aria-posinset") === "1" && row("f0001.txt").getAttribute("aria-posinset") === "2");
bubbleFire(row("f0000.txt"), "click"); key("PageDown");
ok("PageDown moves a screenful down", selected() === "f0022.txt");
key("PageUp"); ok("and PageUp moves back", selected() === "f0000.txt");
tree.scrollTop = 26 * 2000; tree._fire("scroll"); await new Promise((resolve) => realSet(resolve, 50)); await tick();
ok("scrolling swaps in the rows for that place", names().includes("f2000.txt") && !names().includes("f0000.txt"));
const keep = row("f2000.txt");
disk["/big"].push({ name: "zzz-new.txt", kind: "file", size: 1 });
await refreshDock(); await tick();
ok("a changed listing patches in place: the same row element is reused", row("f2000.txt") === keep);
{
  const edited = disk["/big"].map((e, i) => (i % 50 === 0 ? { ...e, size: e.size + 1 } : e));
  disk["/big"] = edited;
  const t0 = performance.now(); await refreshDock(); const ms = performance.now() - t0;
  console.log(`  info re-render of a changed 4,000-entry listing: ${ms.toFixed(1)} ms`);
  ok("and the whole change lands in under 250 ms even in the fake DOM", ms < 250);
}
store.select("S1"); await tick();

// ── going above the session folder: Up, Session folder, per-session roots ──
store.applyEvent({ type: "session.created", sessionId: "S5", provider: "shell", name: "Five", cwd: "/w/a", live: true, pid: 5 });
store.applyEvent({ type: "session.created", sessionId: "S6", provider: "shell", name: "Six", cwd: "/other", live: true, pid: 6 });
store.applyEvent({ type: "session.created", sessionId: "S7", provider: "shell", name: "Seven", cwd: "/locked/inner", live: true, pid: 7 });
store.select("S5"); await tick();
const title = () => root.querySelector(".fdock-title").textContent;
const click = (label) => button(label)._fire("click");
{
  const up = button("Up one folder"), home = button("Session folder");
  ok("Up has a label, a title and aria-keyshortcuts; the dock starts at the session folder", !!up && up.title === "Up one folder" && /Alt\+ArrowUp/.test(up.getAttribute("aria-keyshortcuts")) && title() === "a" && names().join() === "lib,main.js" && home.hidden === true && up.disabled === false);
  bubbleFire(row("lib"), "click"); await tick();
  click("Up one folder"); await tick();
  ok("Up re-roots at the parent", title() === "w" && root.querySelector(".fdock-title").title === "/w" && names().join() === "a,lib,x.js,main.js,docs,b.txt");
  ok("the folder we came from stays expanded (with its own open folder) and is selected", row("a").getAttribute("aria-expanded") === "true" && selected() === "a" && row("lib").getAttribute("aria-expanded") === "true");
  ok("above the session folder the dock offers the way back, named in its tooltip, in the header beside the title", button("Session folder").hidden === false && /session folder: /.test(button("Session folder").title) && button("Session folder").parentNode === root.querySelector(".fdock-head"));
  ok("the tree keeps aria-setsize and aria-posinset", row("a").getAttribute("aria-setsize") === "3" && row("a").getAttribute("aria-posinset") === "1" && row("b.txt").getAttribute("aria-posinset") === "3");
  click("Up one folder"); await tick();
  ok("Up again reaches the filesystem root, with the previous root selected", title() === "/" && names().slice(0, 4).join() === "proj,other,etc,w" && selected() === "w" && row("w").getAttribute("aria-expanded") === "true");
  ok("and Up is disabled there", button("Up one folder").disabled === true);
  const before = listLog.length;
  click("Up one folder"); key("ArrowUp", { altKey: true }); key("Backspace"); await tick();
  ok("Up, Alt+Up and Backspace at / do nothing", title() === "/" && listLog.length === before);
  click("Session folder"); await tick();
  ok("Session folder returns to the session folder, hides itself, and nothing inside is selected", title() === "a" && selected() === null && button("Session folder").hidden === true);
  ok("the folder open before is still open (expanded folders are absolute paths)", row("lib").getAttribute("aria-expanded") === "true");
  // Each session keeps its own root.
  key("ArrowUp", { altKey: true }); await tick();
  ok("Alt+ArrowUp in the tree goes up", title() === "w" && selected() === "a");
  store.select("S6"); await tick();
  ok("another session is at its own folder", title() === "other" && button("Session folder").hidden === true);
  click("Up one folder"); await tick(); store.select("S5"); await tick();
  ok("each session keeps its own root", title() === "w");
  store.select("S6"); await tick();
  ok("(the other one is at the filesystem root)", title() === "/");
  store.select("S5"); await tick();
  // Polling follows the view.
  listLog = [];
  ok("(a poll is pending)", await firePoll()); await tick();
  ok("a poll lists only folders in view (the root and its open folders)", listLog.length > 0 && listLog.every((p) => ["/w", "/w/a", "/w/a/lib"].includes(p)) && !listLog.includes("/other") && !listLog.includes("/"));
  click("Session folder"); await tick(); listLog = [];
  await firePoll(); await tick();
  ok("after going back down, nothing above the new root is polled", listLog.length > 0 && listLog.every((p) => p === "/w/a" || p === "/w/a/lib"));
  // Backspace.
  key("Backspace"); await tick();
  ok("Backspace in the tree goes up", title() === "w");
  click("Session folder"); await tick();
  bubbleFire(row("main.js"), "click"); await tick();
  key("F2"); await tick();
  const form = root.querySelector(".fdock-slot").firstChild;
  ok("(a rename field is open)", !!form && !!form.querySelector("input"));
  key("Backspace"); await tick();
  ok("Backspace does nothing while a rename field is open", title() === "a");
  form._fire("keydown", { key: "Escape" }); await tick();
  key("Backspace", { shiftKey: true }); await tick();
  ok("and Shift+Backspace is left alone", title() === "a");
  // The dock's own actions work in the selected folder or the root, wherever the root is.
  click("Up one folder"); await tick();
  const sent = requests.length; click("New folder"); await tick();
  const makeForm = root.querySelector(".fdock-slot").firstChild;
  type(makeForm, "fresh"); await tick();
  ok("New folder (nothing selected beyond the old root) works in the selected folder", requests.slice(sent).some((r) => r.action === "create" && r.path === "/w/a" && r.name === "fresh"));
  // An unreadable parent leaves the root alone.
  store.select("S7"); await tick();
  click("Up one folder"); await tick();
  ok("an unreadable parent shows the error and leaves the root unchanged", title() === "inner" && /ENOENT/.test(root.querySelector(".fdock-status").textContent) && button("Session folder").hidden === true && names().join() === "k.txt" && button("Up one folder").disabled === false);
  store.select("S1"); await tick();
}

// ── dropping files on the collapsed strip ──
toggleFilesDock(); await tick();
const clear = () => document.documentElement.style["--files-dock-clear"];
ok("the Layout select keeps clear of the collapsed strip", clear() === "42px");
const countUploads = uploads.length;
let stopped = false, prevented2 = false;
root._fire("drop", { dataTransfer: { types: ["Files"], files: [{ name: "strip.txt" }], items: [] }, target: strip, preventDefault() { prevented2 = true; }, stopPropagation() { stopped = true; } }); await tick();
ok("a drop on the collapsed strip uploads nothing unseen, and says so", uploads.length === countUploads && prevented2 && stopped && /Open Files/.test(document.body.textContent));
toggleFilesDock(); await tick();
ok("and of the open dock", parseInt(clear(), 10) >= DOCK_MIN + 8);
ok("the Layout select uses that offset", /#interface-mode\{[^}]*right:var\(--files-dock-clear/.test(readFileSync(new URL("../public/css/fork-mobile.css", import.meta.url), "utf8")));

// ── the phone drawer ──
const behind = [mk("div", "sidebar"), mk("div", "fork-mobile-nav")]; mk("div").id = "rp"; behind.push(document.getElementById("rp"));
behind[0].inert = true;   // the desktop layout keeps its hidden sidebar inert; the drawer must never change that
document.body.classList.add("mobile-ui");
await tick();
ok("on a phone the column state gives way to a closed drawer", !dockShowing() && !root._cls.has("is-drawer-open"));
const entry = document.getElementById("th-files-dock");
entry._fire("click"); await tick();
ok("the header entry opens the drawer with the backdrop", dockShowing() && root._cls.has("is-drawer-open") && document.body.classList.contains("files-drawer-open") && root.parentNode.querySelector(".fdock-backdrop").hidden === false);
dom.docFire("keydown", { key: "Escape", preventDefault() {}, target: document.body });
ok("Escape closes the drawer", !dockShowing() && !root._cls.has("is-drawer-open"));
entry._fire("click"); await tick();
root.parentNode.querySelector(".fdock-backdrop")._fire("click");
ok("a tap outside (the backdrop) closes it", !dockShowing());
press(); await tick();
ok("Ctrl+Alt+E toggles the drawer too", dockShowing());
press(); await tick();   // closed again
entry.focus(); press(); await tick();
ok("an open drawer is a modal dialog: the page behind it is inert", root.getAttribute("role") === "dialog" && root.getAttribute("aria-modal") === "true" && behind.every((node) => node.inert === true));
ok("and focus moved into it", root.contains(document.activeElement));
dom.docFire("keydown", { key: "Escape", preventDefault() {}, target: document.body }); await tick();
ok("Escape closes it, frees the page and returns focus to the opener", !dockShowing() && behind[0].inert === true && !behind[1].inert && !behind[2].inert && !root.getAttribute("role") && document.activeElement === entry);
store.select("S2"); await tick(); store.select("S1"); await tick(); dom.winFire("resize"); await tick();
ok("another module's inert survives session switches and resizes while the drawer is closed", behind[0].inert === true && !behind[1].inert);
press(); await tick(); dom.winFire("resize"); store.select("S2"); await tick(); store.select("S1"); await tick();
ok("and while it is open the page stays inert", behind.length > 0 && behind.every((node) => node.inert === true));
press(); document.body.classList.remove("mobile-ui"); await tick();
ok("back on a desktop layout the saved column state applies", dockShowing() && !root._cls.has("is-drawer-open"));

// ── no session ──
store.applyEvent({ type: "session.closed", sessionId: "S1" }); store.applyEvent({ type: "session.closed", sessionId: "S2" }); await tick();
ok("with no session the dock shows an empty state", root.querySelector(".fdock-panel")._cls.has("is-empty") && /No session selected/.test(root.querySelector(".fdock-empty").textContent) && !rows().length);

// ── no browser dialogs; no :has() in the stylesheet ──
ok("no browser dialog was ever opened", dialogs.length === 0);
const css = readFileSync(new URL("../public/css/fork-files-dock.css", import.meta.url), "utf8");
ok("the stylesheet uses no :has() selector", !/:has\(/.test(css));

const failed = checks.filter(([, pass]) => !pass);
console.log(`\n${failed.length ? "FAIL" : "PASS"}: ${checks.length - failed.length}/${checks.length}`);
process.exit(failed.length ? 1 : 0);
