// Fork: the code view. Replaces the core `text` viewer with a CodeMirror 6 view for files in a recognised
// language (matched by file name, so `--stdin --kind text --name foo.py` highlights too). CodeMirror lives in a
// separate, code-split bundle (tools/code-editor-entry.js -> /vendor/code/core.js plus one chunk per language)
// that is imported lazily on the first such preview. Nothing under public/js imports an npm package, so this
// module loads in the plain-Node fake-DOM tests.
//
// Editing (read-only by default, started by an Edit toggle in the tab toolbar or at once for a file opened from Files)
// saves through POST /api/content/<id>/save (src/fork/content-edit.js). Only file-backed previews up to 1 MiB with one
// kind of line ending can be edited.
import { h } from "./util.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { renderText } from "./ui/content-renderers.js";
import { repaintDock } from "./ui/content-dock.js";
import { recoverEditor } from "./ui/files.js";
import { toast } from "./ui/toast.js";
import { pinDocument } from "./fork-doc-tabs.js";
import { mountGitMeta } from "./fork-git-tabs.js";
import { createBundleLoader, fetchJson, storageGet, storageSet, svgMarkup } from "./fork-util.js";

export const LIMITS = { chars: 5 * 1024 * 1024, line: 10000 };
const PLAIN_TEXT = /\.(txt|log)$/i;
const MAX_EDIT_BYTES = 1024 * 1024;       // the server's save limit (src/files.js MAX_TEXT_BYTES)
const NOT_EDITABLE = new Set(["too_large", "not_text", "mixed_eol", "hard_link", "read_only"]);

const codeBundle = createBundleLoader(() => import(new URL("/vendor/code/core.js", document.baseURI).href));
// Test seam: tests have no bundle; they inject a stand-in (or a failing loader).
export function __setCodeBundleLoader(fn) { codeBundle.setLoader(fn); }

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
const lf = (text) => text.replace(/\r\n?/g, "\n");
const eolOf = (value) => (value.match(/\r\n|\r|\n/g) || [])[0] || "\n";

const PENCIL = svgMarkup('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>', { size: 14 });
const DISK = svgMarkup('<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4"/><path d="M8 20v-6h8v6"/>', { size: 14 });
const WRAP = svgMarkup('<path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M14 15l-2 3 2 3"/><path d="M3 18h5"/>', { size: 14 });

// Line wrap is one preference per browser: every open code view follows it.
const WRAP_KEY = "clideck.codeWrap";
let wrapOn = null;
const wrapViews = new Set();
const wrapPref = () => { if (wrapOn === null) wrapOn = storageGet(WRAP_KEY) === "1"; return wrapOn; };
function setWrapPref(on) {
  wrapOn = on;
  storageSet(WRAP_KEY, on ? "1" : "0");
  for (const apply of wrapViews) apply(on);
}

function api(method, path, body) {
  return fetchJson(path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function readEditableDisk(sourceUrl) {
  const disk = await api("GET", sourceUrl);
  const fail = (message, code) => Object.assign(new Error(message), { code });
  if (disk.writable === false) throw fail(disk.reason === "too_large" ? "Over 1 MiB: opened read-only." : "Not UTF-8 text: opened read-only.", disk.reason);
  if (new Set(disk.text.match(/\r\n|\r|\n/g) || []).size > 1) throw fail("Mixed line endings: edit it elsewhere to keep them.", "mixed_eol");
  if (disk.links > 1) throw fail("Hard-linked file: edit it elsewhere to keep the link.", "hard_link");
  return disk;
}

function renderConflictBanner(banner, onReload, onKeep) {
  banner.replaceChildren();
  const message = h("span"); message.textContent = "This file changed on disk while you were editing.";
  const reload = h("button", "cv-btn", "Reload"); reload.type = "button"; reload.title = "Discard your changes and load the file from disk";
  const keep = h("button", "cv-btn", "Keep mine"); keep.type = "button"; keep.title = "Keep your text; Save will overwrite the file on disk";
  reload.addEventListener("click", onReload);
  keep.addEventListener("click", onKeep);
  banner.append(message, reload, keep);
  banner.hidden = false;
}

function renderGoneBanner(banner, item, { getText, getEol, onRecreate }) {
  banner.replaceChildren();
  const message = h("span"); message.textContent = "This file is no longer on disk. Your text is still here.";
  const recreate = h("button", "cv-btn", "Recreate file"); recreate.type = "button"; recreate.title = "Create the file again at its old path and save your text to it";
  const download = h("button", "cv-btn", "Download text"); download.type = "button"; download.title = "Save a copy of your text as a download";
  recreate.addEventListener("click", () => onRecreate(recreate));
  download.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([getText().replace(/\n/g, getEol())], { type: "text/plain;charset=utf-8" }));
    const link = h("a"); link.href = url; link.download = (item.name || "file") + ".unsaved.txt";
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  banner.append(message, recreate, download);
  banner.hidden = false;
}

function buildEditToolbar(controller) {
  const tools = h("div", "cv-tools");
  const editButton = h("button", "cd-viewer-action cv-edit", PENCIL); editButton.type = "button"; editButton.disabled = true;
  const saveButton = h("button", "cd-viewer-action cv-save", DISK); saveButton.type = "button";
  saveButton.title = "Save (Ctrl+S)"; saveButton.setAttribute("aria-label", "Save"); saveButton.hidden = true; saveButton.disabled = true;
  const wrapButton = h("button", "cd-viewer-action cv-wrap", WRAP); wrapButton.type = "button";
  const paintWrap = (on) => {
    wrapButton.setAttribute("aria-pressed", String(on)); wrapButton.classList.toggle("on", on);
    wrapButton.title = on ? "Line wrap: on" : "Line wrap: off"; wrapButton.setAttribute("aria-label", wrapButton.title);
  };
  const applyWrap = (on) => { controller.setWrap(on); paintWrap(on); };
  paintWrap(wrapPref());
  wrapViews.add(applyWrap);
  wrapButton.addEventListener("click", () => { setWrapPref(!wrapPref()); controller.focus(); });
  tools.append(wrapButton, editButton, saveButton);
  return { tools, editButton, saveButton, disposeWrap: () => wrapViews.delete(applyWrap) };
}

// Edit toggle, Save, the unsaved dot, the conflict banner and the close / unload guards for one code view.
function attachEditing(item, controller, { host, note, banner }, text) {
  const sourceUrl = "/api/content/" + encodeURIComponent(item.id) + "/source?sessionId=" + encodeURIComponent(item.sessionId);
  const saveUrl = "/api/content/" + encodeURIComponent(item.id) + "/save";
  const { tools, editButton, saveButton, disposeWrap } = buildEditToolbar(controller);
  host._viewerTools = tools;

  let editing = false, busy = false, discardApproved = false, disposed = false, checking = false;
  let base = null, diskChange = null, idle = "Read-only", flash = null;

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
  const hideBanner = () => { banner.hidden = true; banner.replaceChildren(); diskChange = null; };
  const adopt = (disk) => {
    base = { revision: disk.revision, eol: eolOf(disk.text), text: lf(disk.text) };
    controller.setText(base.text); item.dirty = false; repaintDock();
  };

  host._onDirty = () => { flash = null; if (dirty()) pinDocument(item); item.dirty = dirty(); paint(); repaintDock(); };
  if (!item.sourcePath) refuse("Sent inline: no file to save to.");
  else if (new TextEncoder().encode(text).length > MAX_EDIT_BYTES) refuse("Over 1 MiB: opened read-only.");
  else { editButton.disabled = false; paint(); }

  const showBanner = (disk) => {
    diskChange = disk; flash = null;
    renderConflictBanner(banner,
      () => { const latest = diskChange; controller.focus(); hideBanner(); adopt(latest); say("Reloaded from disk."); },
      () => {
        const latest = diskChange; controller.focus(); hideBanner();
        base = { revision: latest.revision, eol: eolOf(latest.text), text: lf(latest.text) };
        controller.markSaved(base.text);
        say("Keeping your version · Save overwrites the file", "dirty");
      });
  };

  const showGone = () => {
    flash = null;
    renderGoneBanner(banner, item, {
      getText: () => controller.text(),
      getEol: () => base.eol,
      onRecreate: async (button) => {
        const path = String(item.sourcePath || ""), cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
        button.disabled = true;
        try {
          await api("POST", "/api/files", { sessionId: item.sessionId, action: "create", path: path.slice(0, cut) || "/", name: path.slice(cut + 1), kind: "file" });
          const disk = await readEditableDisk(sourceUrl);
          base = { revision: disk.revision, eol: base.eol, text: lf(disk.text) };
          hideBanner(); controller.focus(); await save();
        } catch (error) { button.disabled = false; say(error.message || "Could not recreate the file.", "bad"); }
      },
    });
    paint();
  };

  async function startEditing({ focus = true } = {}) {
    if (busy || disposed || editing || editButton.disabled) return;
    busy = true; say("Checking the file…");
    try {
      const disk = await readEditableDisk(sourceUrl);
      if (disposed) return;
      base = { revision: disk.revision, eol: eolOf(disk.text), text: lf(disk.text) };
      if (base.text !== controller.text()) controller.setText(base.text);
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

  async function save() {
    if (!editing || busy || disposed || !dirty()) return;
    busy = true; say("Saving…");
    try {
      const disk = await readEditableDisk(sourceUrl);
      if (disposed) return;
      if (disk.revision !== base.revision) { showBanner(disk); return; }
      const value = controller.text();
      const result = await api("POST", saveUrl, { sessionId: item.sessionId, text: value.replace(/\n/g, base.eol), revision: base.revision });
      base = { ...base, revision: result.revision, text: value };
      hideBanner();
      controller.markSaved(value);
      item.dirty = dirty();
      if (dirty()) { flash = null; paint(); } else say("Saved");
      repaintDock();
    } catch (error) {
      if (error.code === "not_found") showGone();
      else if (error.code === "conflict") { try { const disk = await readEditableDisk(sourceUrl); if (!disposed) showBanner(disk); } catch (again) { say(again.message, "bad"); } }
      else { say(error.message || "Could not save.", "bad"); toast({ type: "error", body: "Could not save " + (item.name || "the file") + ": " + (error.message || "unknown error") }); }
    } finally { busy = false; paint(); }
  }
  host._save = save;

  async function checkDisk() {
    if (!editing || busy || checking || disposed || host.hidden) return;
    checking = true;
    try {
      const disk = await readEditableDisk(sourceUrl);
      if (disposed || !editing || busy || disk.revision === base.revision) return;
      if (dirty()) showBanner(disk); else { adopt(disk); say("Reloaded: the file changed on disk."); }
    } catch {} finally { checking = false; }
  }

  editButton.addEventListener("click", () => { if (editButton.disabled) return; if (editing) { stopEditing(); controller.focus(); } else startEditing(); });
  saveButton.addEventListener("click", () => { save(); controller.focus(); });
  const onSaveKey = (event) => {
    if (event.defaultPrevented || !editing || !(event.ctrlKey || event.metaKey) || event.altKey || String(event.key).toLowerCase() !== "s") return;
    event.preventDefault(); save();
  };
  const onFocus = () => { checkDisk(); };
  const onVisible = () => { if (document.visibilityState !== "hidden") checkDisk(); };
  const beforeUnload = (event) => { if (dirty()) { event.preventDefault(); event.returnValue = ""; } };
  host.addEventListener("keydown", onSaveKey); tools.addEventListener("keydown", onSaveKey);
  window.addEventListener("focus", onFocus); window.addEventListener("beforeunload", beforeUnload);
  document.addEventListener("visibilitychange", onVisible);
  let observer = null;
  if (typeof MutationObserver === "function") { observer = new MutationObserver(onFocus); observer.observe(host, { attributes: true, attributeFilter: ["hidden"] }); }

  host._beforeClose = () => {
    if (!dirty()) return true;
    discardApproved = confirm("Discard your unsaved changes to " + (item.name || "this file") + "?");
    return discardApproved;
  };
  return {
    start: startEditing,
    dispose() {
      disposed = true; disposeWrap();
      host.removeEventListener("keydown", onSaveKey); tools.removeEventListener("keydown", onSaveKey);
      window.removeEventListener("focus", onFocus); window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("visibilitychange", onVisible);
      if (observer) observer.disconnect();
      if (dirty() && !discardApproved) { try { recoverEditor(item.sourcePath || item.name, controller.text(), base ? base.eol : "\n", "This tab closed before you saved."); } catch {} }
      item.dirty = false;
    },
  };
}

export function buildCode(item, report, options = {}) {
  const edit = options.edit === undefined ? item.edit === true : options.edit;
  const focus = options.focus === undefined ? item.preview !== true : options.focus;
  const host = h("div", "cd-code");
  host.appendChild(h("div", "cd-loading", "Loading…"));
  let controller = null, disposed = false, editing = null, unmountGit = null;
  host._dispose = () => {
    disposed = true;
    if (unmountGit) { unmountGit(); unmountGit = null; }
    if (editing) { editing.dispose(); editing = null; }
    if (controller) { try { controller.destroy(); } catch {} controller = null; }
  };
  const plain = (text) => {
    if (unmountGit) { unmountGit(); unmountGit = null; }
    host.className = "cd-render"; host._readText = undefined; host._codeView = undefined; host._focus = undefined;
    if (host._viewerTools) { host._viewerTools = undefined; repaintDock(); }
    host.replaceChildren(renderText(text));
  };

  const textPromise = fetch(item.url).then((r) => { if (r.ok === false) throw new Error("HTTP " + r.status); return r.text(); });
  const bundlePromise = codeBundle.load().catch(() => null);
  host._ready = Promise.all([textPromise, bundlePromise]).then(async ([text, bundle]) => {
    if (disposed) return;
    if (!bundle || typeof bundle.openView !== "function" || heavyReason(text) || (!bundle.matchLanguage(item.name, { path: item.sourcePath, text }) && !edit)) { plain(text); return; }
    const parent = h("div", "cv-editor");
    const meta = h("div", "cv-meta");
    const label = h("span", "cv-lang");
    const note = h("span", "cv-note"); note.textContent = "Read-only";
    meta.append(label);
    // The file's repository and branch (fork-git-tabs.js keeps it current); nothing for a preview sent inline.
    if (item.sourcePath) { const git = h("span", "cv-git"); git.hidden = true; meta.append(git); unmountGit = mountGitMeta(git, item); }
    meta.append(note);
    const banner = h("div", "cv-banner"); banner.setAttribute("role", "alert"); banner.hidden = true;
    host.replaceChildren(meta, banner, parent);
    try {
      controller = await bundle.openView({
        parent, doc: text, name: item.name, path: item.sourcePath, wrap: wrapPref(), plain: edit,
        onChange: () => { if (host._onDirty) host._onDirty(); },
        onSave: () => { if (host._save) host._save(); },
      });
    } catch { if (!disposed) plain(text); return; }
    if (disposed) { controller.destroy(); controller = null; return; }
    label.textContent = controller.language + " · " + lineWord(controller.lines());
    host._readText = () => controller.text();
    host._codeView = controller;
    host._focus = () => controller.focus();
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
