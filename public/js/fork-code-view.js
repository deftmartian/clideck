// Fork: the code view. Replaces the core `text` viewer with a CodeMirror 6 view for files in a recognised
// language (matched by file name, so `--stdin --kind text --name foo.py` highlights too). CodeMirror lives in a
// separate, code-split bundle (tools/code-editor-entry.js -> /vendor/code/core.js plus one chunk per language)
// that is imported lazily on the first such preview. Nothing under public/js imports an npm package, so this
// module loads in the plain-Node fake-DOM tests.
//
// The view falls back to the core renderText (the exact behaviour before this module) when the bundle cannot
// load, no language matches (unless the file was opened from Files to edit: `item.edit`, then it is an
// unhighlighted editor), any line is over ~10k characters or the file is over ~5 MB. `.txt` and `.log` leave
// renderText only for such an `item.edit`; markdown keeps its rendered viewer (fork-markdown-edit.js adds an
// Edit control that builds this view in the same tab). Read-along and "read this tab" take the document text
// from `node._readText`, because CodeMirror renders only the lines on screen.
//
// Editing (read-only by default, started by an Edit toggle in the tab toolbar or at once for a file opened from Files) saves through POST /api/content/<id>/save,
// a route that takes the file from the engine's content entry, never from this page (src/fork/content-edit.js).
// Only file-backed previews up to 1 MiB with one kind of line ending can be edited.
import { h } from "./util.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { renderText } from "./ui/content-renderers.js";
import { repaintDock } from "./ui/content-dock.js";
import { recoverEditor } from "./ui/files.js";
import { toast } from "./ui/toast.js";
import { pinDocument } from "./fork-doc-tabs.js";

export const LIMITS = { chars: 5 * 1024 * 1024, line: 10000 };
const PLAIN_TEXT = /\.(txt|log)$/i;

let loader = () => import(new URL("/vendor/code/core.js", document.baseURI).href);
let loading = null;
// Test seam: tests have no bundle; they inject a stand-in (or a failing loader).
export function __setCodeBundleLoader(fn) { loader = fn; loading = null; }
function loadBundle() {
  if (!loading) loading = Promise.resolve().then(() => loader()).catch((error) => { loading = null; throw error; });
  return loading;
}

// Why this document should not go through CodeMirror, or "" when it may.
export function heavyReason(text) {
  if (text.length > LIMITS.chars) return "large";
  for (let start = 0; start <= text.length;) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    if (end - start > LIMITS.line) return "long-line";
    start = end + 1;
  }
  return "";
}

const lineWord = (n) => n + (n === 1 ? " line" : " lines");

const ICON = (inner) => '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + "</svg>";
const PENCIL = ICON('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>');
const DISK = ICON('<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4"/><path d="M8 20v-6h8v6"/>');
const WRAP_KEY = "clideck.codeWrap";
// Line wrap is one preference per browser: every open code view follows it, so toggling it in one tab repaints the others.
let wrapOn = null;
const wrapPref = () => { if (wrapOn === null) { try { wrapOn = localStorage.getItem(WRAP_KEY) === "1"; } catch { wrapOn = false; } } return wrapOn; };
const wrapViews = new Set();
function setWrapPref(on) {
  wrapOn = on;
  try { localStorage.setItem(WRAP_KEY, on ? "1" : "0"); } catch {}
  for (const apply of wrapViews) apply(on);
}
const WRAP = ICON('<path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M14 15l-2 3 2 3"/><path d="M3 18h5"/>');
const MAX_EDIT_BYTES = 1024 * 1024;       // the server's save limit (src/files.js MAX_TEXT_BYTES)
const lf = (text) => text.replace(/\r\n?/g, "\n");

async function api(method, path, body) {
  const response = await fetch(path, { method, cache: "no-store", ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.ok === false || !data || data.ok === false) {
    const error = new Error((data && data.message) || "HTTP " + response.status);
    error.code = data && data.error; error.status = response.status;
    throw error;
  }
  return data;
}

// Edit toggle, Save, the unsaved dot, the conflict banner and the close / unload guards for one code view.
// `ui` carries the pieces buildCode made: { host, note, banner }. Returns { dispose() }.
function attachEditing(item, controller, ui, text) {
  const { host, note, banner } = ui;
  const sourceUrl = "/api/content/" + encodeURIComponent(item.id) + "/source?sessionId=" + encodeURIComponent(item.sessionId);
  const saveUrl = "/api/content/" + encodeURIComponent(item.id) + "/save";
  const tools = h("div", "cv-tools");
  const editButton = h("button", "cd-viewer-action cv-edit", PENCIL); editButton.type = "button"; editButton.disabled = true;
  const saveButton = h("button", "cd-viewer-action cv-save", DISK); saveButton.type = "button";
  saveButton.title = "Save (Ctrl+S)"; saveButton.setAttribute("aria-label", "Save"); saveButton.hidden = true; saveButton.disabled = true;
  const wrapButton = h("button", "cd-viewer-action cv-wrap", WRAP); wrapButton.type = "button";
  const paintWrap = (on) => { wrapButton.setAttribute("aria-pressed", String(on)); wrapButton.classList.toggle("on", on); wrapButton.title = on ? "Line wrap: on" : "Line wrap: off"; wrapButton.setAttribute("aria-label", wrapButton.title); };
  const applyWrap = (on) => { controller.setWrap(on); paintWrap(on); };
  paintWrap(wrapPref());
  wrapViews.add(applyWrap);
  wrapButton.addEventListener("click", () => { setWrapPref(!wrapPref()); controller.focus(); });
  tools.append(wrapButton, editButton, saveButton);
  host._viewerTools = tools;

  let editing = false, busy = false, discardApproved = false, disposed = false;
  let base = null;                    // { revision, eol, text }: the file as last read from, or written to, disk
  let diskChange = null;              // the newer disk state the banner is offering
  let idle = "Read-only";             // the note while not editing (or why editing is refused)
  let flash = null;                   // a transient note: { text, tone }, cleared by the next edit

  const dirty = () => controller.isDirty();
  const paint = () => {
    const [message, tone] = flash ? [flash.text, flash.tone]
      : !editing ? [idle, ""]
      : dirty() ? ["Unsaved changes · Ctrl+S saves", "dirty"] : ["Editing · UTF-8", ""];
    note.textContent = message;
    note.classList.toggle("dirty", tone === "dirty"); note.classList.toggle("bad", tone === "bad");
    const label = editButton.disabled ? idle : editing ? "Stop editing" : "Edit this file";
    editButton.title = label; editButton.setAttribute("aria-label", editButton.disabled ? "Edit: " + idle : label);
    editButton.setAttribute("aria-pressed", String(editing)); editButton.classList.toggle("on", editing);
    saveButton.hidden = !editing; saveButton.disabled = !editing || busy || !dirty();
  };
  const say = (message, tone = "") => { flash = { text: message, tone }; paint(); };
  const refuse = (reason) => { idle = "Read-only \u00b7 " + reason; editButton.disabled = true; flash = null; paint(); };
  host._onDirty = () => {
    flash = null;                                       // any edit retires a transient note ("Saved", "Keeping your version")
    if (dirty()) pinDocument(item);                     // an edit keeps a Files preview tab from being replaced
    item.dirty = dirty(); paint(); repaintDock();
  };

  if (!item.sourcePath) refuse("Sent inline: no file to save to.");
  else if (new TextEncoder().encode(text).length > MAX_EDIT_BYTES) refuse("Over 1 MiB: opened read-only.");
  else { editButton.disabled = false; paint(); }

  const eolOf = (value) => (value.match(/\r\n|\r|\n/g) || [])[0] || "\n";
  const hideBanner = () => { banner.hidden = true; banner.replaceChildren(); diskChange = null; };
  // Take a disk state as the buffer (a reload): history and dirty state start over.
  const adopt = (disk) => {
    base = { revision: disk.revision, eol: eolOf(disk.text), text: lf(disk.text) };
    controller.setText(base.text); item.dirty = false; repaintDock();
  };
  const showBanner = (disk) => {
    diskChange = disk; flash = null;                     // a stuck "Saving…" would sit behind the banner
    banner.replaceChildren();
    const message = h("span"); message.textContent = "This file changed on disk while you were editing.";
    const reload = h("button", "cv-btn", "Reload"); reload.type = "button"; reload.title = "Discard your changes and load the file from disk";
    const keep = h("button", "cv-btn", "Keep mine"); keep.type = "button"; keep.title = "Keep your text; Save will overwrite the file on disk";
    reload.addEventListener("click", () => { const disk = diskChange; controller.focus(); hideBanner(); adopt(disk); say("Reloaded from disk."); });
    keep.addEventListener("click", () => {
      const disk = diskChange; controller.focus(); hideBanner();   // focus first: a hidden focused button would drop it
      base = { revision: disk.revision, eol: eolOf(disk.text), text: lf(disk.text) };
      controller.markSaved(base.text);   // the disk is the baseline now, so undoing back to the old text still reads as unsaved
      say("Keeping your version · Save overwrites the file", "dirty");
    });
    banner.append(message, reload, keep); banner.hidden = false;
  };

  // The file was deleted or moved away while its text was open. The text is still here: say so, and offer to put the
  // file back (an empty file at the same path, then this text saved over it) or to take the text away as a download.
  const showGone = () => {
    flash = null; banner.replaceChildren();
    const message = h("span"); message.textContent = "This file is no longer on disk. Your text is still here.";
    const recreate = h("button", "cv-btn", "Recreate file"); recreate.type = "button"; recreate.title = "Create the file again at its old path and save your text to it";
    const download = h("button", "cv-btn", "Download text"); download.type = "button"; download.title = "Save a copy of your text as a download";
    recreate.addEventListener("click", async () => {
      const path = String(item.sourcePath || ""), cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
      recreate.disabled = true;
      try {
        await api("POST", "/api/files", { sessionId: item.sessionId, action: "create", path: path.slice(0, cut) || "/", name: path.slice(cut + 1), kind: "file" });
        const disk = await readDisk();
        base = { revision: disk.revision, eol: base.eol, text: lf(disk.text) };   // the new, empty file is the baseline; the buffer stays unsaved
        hideBanner(); controller.focus(); await save();
      } catch (error) { recreate.disabled = false; say(error.message || "Could not recreate the file.", "bad"); }
    });
    download.addEventListener("click", () => {
      const url = URL.createObjectURL(new Blob([controller.text().replace(/\n/g, base.eol)], { type: "text/plain;charset=utf-8" }));
      const link = h("a"); link.href = url; link.download = (item.name || "file") + ".unsaved.txt";
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    banner.append(message, recreate, download); banner.hidden = false; paint();
  };

  // The engine's view of the file. "Not editable now" arrives as an error with a code.
  async function readDisk() {
    const disk = await api("GET", sourceUrl);
    const fail = (message, code) => Object.assign(new Error(message), { code });
    if (disk.writable === false) throw fail(disk.reason === "too_large" ? "Over 1 MiB: opened read-only." : "Not UTF-8 text: opened read-only.", disk.reason);
    if (new Set(disk.text.match(/\r\n|\r|\n/g) || []).size > 1) throw fail("Mixed line endings: edit it elsewhere to keep them.", "mixed_eol");
    // A save replaces the file, which would split a hard link from its twins. The engine refuses the write too;
    // looking here refuses before anything is typed, and again before every save.
    if (disk.links > 1) throw fail("Hard-linked file: edit it elsewhere to keep the link.", "hard_link");
    return disk;
  }
  const NOT_EDITABLE = new Set(["too_large", "not_text", "mixed_eol", "hard_link", "read_only"]);

  async function startEditing({ focus = true } = {}) {
    if (busy || disposed || editing || editButton.disabled) return;
    busy = true; say("Checking the file…");
    try {
      const disk = await readDisk();
      if (disposed) return;
      base = { revision: disk.revision, eol: eolOf(disk.text), text: lf(disk.text) };
      if (base.text !== controller.text()) controller.setText(base.text);   // it changed since this tab was drawn
      controller.setEditable(true); editing = true; flash = null;
      busy = false; paint(); if (focus) controller.focus();
    } catch (error) {
      if (NOT_EDITABLE.has(error.code)) refuse(error.message); else say(error.message || "Could not reach the engine.", "bad");
    } finally { busy = false; }
  }
  function stopEditing() {
    if (busy) return;
    if (dirty() && !confirm("Discard your unsaved changes to " + (item.name || "this file") + "?")) return;
    if (dirty()) controller.setText(base.text);
    controller.setEditable(false); editing = false; hideBanner(); flash = null; item.dirty = false;
    paint(); repaintDock();
  }
  // Toolbar clicks hand focus back to the editor (a focused button would let Ctrl+S reach the browser's Save Page).
  editButton.addEventListener("click", () => { if (editButton.disabled) return; if (editing) { stopEditing(); controller.focus(); } else startEditing(); });   // startEditing focuses the editor itself
  saveButton.addEventListener("click", () => { save(); controller.focus(); });
  // Belt and braces: while editing, Ctrl/Cmd+S saves wherever focus is inside the viewer (the editor's own keymap
  // handles it first and marks the event prevented).
  const onSaveKey = (event) => {
    if (event.defaultPrevented || !editing || !(event.ctrlKey || event.metaKey) || event.altKey || String(event.key).toLowerCase() !== "s") return;
    event.preventDefault(); save();
  };
  host.addEventListener("keydown", onSaveKey);
  tools.addEventListener("keydown", onSaveKey);   // the toolbar lives in the dock header, outside the viewer node

  async function save() {
    if (!editing || busy || disposed || !dirty()) return;
    busy = true; say("Saving…");
    try {
      const disk = await readDisk();                              // look again before writing
      if (disposed) return;
      if (disk.revision !== base.revision) { showBanner(disk); return; }
      const value = controller.text();
      const result = await api("POST", saveUrl, { sessionId: item.sessionId, text: value.replace(/\n/g, base.eol), revision: base.revision });
      base = { ...base, revision: result.revision, text: value };
      hideBanner();
      controller.markSaved(value);   // the disk holds `value`; anything typed during the save stays unsaved
      item.dirty = dirty();
      if (dirty()) { flash = null; paint(); } else say("Saved");   // typing during the save leaves unsaved text: say so
      repaintDock();
    } catch (error) {
      if (error.code === "not_found") showGone();
      else if (error.code === "conflict") { try { const disk = await readDisk(); if (!disposed) showBanner(disk); } catch (again) { say(again.message, "bad"); } }
      else { say(error.message || "Could not save.", "bad"); toast({ type: "error", body: "Could not save " + (item.name || "the file") + ": " + (error.message || "unknown error") }); }
    } finally { busy = false; paint(); }
  }
  host._save = save;                                              // the editor's Ctrl/Cmd+S

  // The file may change underneath an open editor: look again when the window or this tab regains focus.
  let checking = false;
  async function checkDisk() {
    if (!editing || busy || checking || disposed || host.hidden) return;
    checking = true;
    try {
      const disk = await readDisk();
      if (disposed || !editing || busy || disk.revision === base.revision) return;
      if (dirty()) showBanner(disk); else { adopt(disk); say("Reloaded: the file changed on disk."); }
    } catch {}
    finally { checking = false; }
  }
  const onFocus = () => { checkDisk(); };
  const onVisible = () => { if (document.visibilityState !== "hidden") checkDisk(); };
  const beforeUnload = (event) => { if (dirty()) { event.preventDefault(); event.returnValue = ""; } };
  window.addEventListener("focus", onFocus);
  window.addEventListener("beforeunload", beforeUnload);
  document.addEventListener("visibilitychange", onVisible);
  let observer = null;
  if (typeof MutationObserver === "function") { observer = new MutationObserver(onFocus); observer.observe(host, { attributes: true, attributeFilter: ["hidden"] }); }

  // Closing or reloading a tab with unsaved edits asks first; if the tab goes some other way (the engine
  // dropped it, the session ended) the text is offered back in a recovery window instead of vanishing.
  host._beforeClose = () => {
    if (!dirty()) return true;
    discardApproved = confirm("Discard your unsaved changes to " + (item.name || "this file") + "?");
    return discardApproved;
  };
  return {
    start: startEditing,
    dispose() {
      disposed = true;
      wrapViews.delete(applyWrap);
      host.removeEventListener("keydown", onSaveKey); tools.removeEventListener("keydown", onSaveKey);
      window.removeEventListener("focus", onFocus); window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("visibilitychange", onVisible);
      if (observer) observer.disconnect();
      if (dirty() && !discardApproved) { try { recoverEditor(item.sourcePath || item.name, controller.text(), base ? base.eol : "\n", "This tab closed before you saved."); } catch {} }
      item.dirty = false;
    },
  };
}

// `edit` (default: `item.edit`) asks for the editor to open already editable (a file opened from Files, or a
// Markdown tab switched to Edit), and for a file with no recognised language to open unhighlighted instead of
// falling back to the read-only plain view. `focus` says whether editing takes the keyboard (default: not in a
// Files preview tab, which leaves it in Files).
export function buildCode(item, report, options = {}) {
  const edit = options.edit === undefined ? item.edit === true : options.edit;
  const focus = options.focus === undefined ? item.preview !== true : options.focus;
  const host = h("div", "cd-code");
  host.appendChild(h("div", "cd-loading", "Loading…"));
  let controller = null, disposed = false, editing = null;
  host._dispose = () => {
    disposed = true;
    if (editing) { editing.dispose(); editing = null; }
    if (controller) { try { controller.destroy(); } catch {} controller = null; }
  };
  const plain = (text) => {
    host.className = "cd-render"; host._readText = undefined; host._codeView = undefined; host._focus = undefined;
    if (host._viewerTools) { host._viewerTools = undefined; repaintDock(); }
    host.replaceChildren(renderText(text));
  };

  const textPromise = fetch(item.url).then((r) => { if (r.ok === false) throw new Error("HTTP " + r.status); return r.text(); });
  const bundlePromise = loadBundle().catch(() => null);
  host._ready = Promise.all([textPromise, bundlePromise]).then(async ([text, bundle]) => {
    if (disposed) return;
    if (!bundle || typeof bundle.openView !== "function" || heavyReason(text) || (!bundle.matchLanguage(item.name) && !edit)) { plain(text); return; }
    const parent = h("div", "cv-editor");
    const meta = h("div", "cv-meta");
    const label = h("span", "cv-lang");
    const note = h("span", "cv-note"); note.textContent = "Read-only";
    meta.append(label, note);
    const banner = h("div", "cv-banner"); banner.setAttribute("role", "alert"); banner.hidden = true;
    host.replaceChildren(meta, banner, parent);
    try {
      controller = await bundle.openView({
        parent, doc: text, name: item.name, wrap: wrapPref(), plain: edit,
        onChange: () => { if (host._onDirty) host._onDirty(); },
        onSave: () => { if (host._save) host._save(); },
      });
    } catch { if (!disposed) plain(text); return; }
    if (disposed) { controller.destroy(); controller = null; return; }
    label.textContent = controller.language + " · " + lineWord(controller.lines());
    host._readText = () => controller.text();
    host._codeView = controller;
    host._focus = () => controller.focus();   // Ctrl+Alt+. and tab moves land in the editor, not on the wrapper
    editing = attachEditing(item, controller, { host, note, banner }, text);
    repaintDock();
    if (edit) await editing.start({ focus });
  }).catch((error) => {
    if (disposed) return;
    const box = h("div", "cd-error"); box.setAttribute("role", "alert");
    box.textContent = "Couldn’t load this content" + (error && error.message ? " — " + error.message : ".");
    host.replaceChildren(box);
    report("Couldn’t load this " + (item.kind || "content") + " preview" + (error && error.message ? ": " + error.message : "."));
  });
  return host;
}

export function initCodeView() {
  const original = viewerFor("text");
  if (!original || typeof original.build !== "function") return;
  registerCoreViewer({
    kind: "text", icon: original.icon,
    build: (item, fail) => (PLAIN_TEXT.test(String(item.name || "")) && item.edit !== true ? original.build(item, fail) : buildCode(item, fail)),
  });
}
