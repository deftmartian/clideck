// Fork: Markdown documents that can be edited in their own tab. The core viewer draws a rendered preview and
// nothing else. This one wraps it: an "Edit" control in the tab toolbar switches the same tab to the code view
// (fork-code-view.js: highlighted Markdown, Ctrl+S save, dirty guard, disk-change banner, recovery window), and
// "Preview" switches back, re-rendering from the text in the editor, saved or not.
//
// The code view is built on the first Edit and then kept (hidden) while previewing, so unsaved edits, undo
// history and the dirty mark survive the toggle. Only a file on disk can be edited: a document sent with
// `clideck show --stdin` has no path to save to, and its Edit control stays disabled.
import { h } from "./util.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { markdownShell, repaintDock } from "./ui/content-dock.js";
import { buildCode } from "./fork-code-view.js";
import { toast } from "./ui/toast.js";

const ICON = (inner) => '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + "</svg>";
const PENCIL = ICON('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>');
const EYE = ICON('<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>');

function buildMarkdown(item, fail) {
  const host = h("div", "cd-md-edit");
  const previewHost = h("div", "cd-render");
  previewHost.appendChild(h("div", "cd-loading", "Loading…"));
  host.appendChild(previewHost);

  let text = null, mode = "preview", codeHost = null, switching = false, disposed = false;
  const tools = h("div", "cv-tools cv-md-tools");
  const modeButton = h("button", "cd-viewer-action cv-mode"); modeButton.type = "button";
  const editable = !!item.sourcePath;

  const paint = () => {
    const editing = mode === "edit";
    modeButton.innerHTML = (editing ? EYE : PENCIL) + "<span>" + (editing ? "Preview" : "Edit") + "</span>";
    const label = !editable ? "Edit: sent inline, no file to save to." : editing ? "Preview the rendered Markdown" : "Edit this file";
    modeButton.title = label; modeButton.setAttribute("aria-label", editing ? "Preview" : "Edit");
    modeButton.setAttribute("aria-pressed", String(editing)); modeButton.classList.toggle("on", editing);
    modeButton.disabled = !editable || text === null || switching;
    const inner = editing && codeHost && codeHost._viewerTools ? [codeHost._viewerTools] : [];
    tools.replaceChildren(modeButton, ...inner);
  };
  // Read at every toolbar paint: the code view's own tools exist only once its bundle has loaded.
  Object.defineProperty(host, "_viewerTools", { get() { paint(); return tools; }, configurable: true });

  previewHost.tabIndex = -1;   // focusable, so Ctrl+S has somewhere to land while previewing
  const renderPreview = (source) => { text = source; previewHost.replaceChildren(markdownShell(source, item)); };
  fetch(item.url).then((response) => { if (response.ok === false) throw new Error("HTTP " + response.status); return response.text(); })
    .then((source) => { if (!disposed) { renderPreview(source); paint(); repaintDock(); } })
    .catch((error) => {
      if (disposed) return;
      const box = h("div", "cd-error"); box.setAttribute("role", "alert");
      box.textContent = "Couldn't load this content" + (error && error.message ? " — " + error.message : ".");
      previewHost.replaceChildren(box);
      fail("Couldn't load this markdown preview" + (error && error.message ? ": " + error.message : "."));
    });

  async function toEdit() {
    if (switching || !editable || text === null) return;
    if (!codeHost) {
      switching = true; paint();
      codeHost = buildCode(item, fail, { edit: true, focus: true });
      codeHost.hidden = true; host.appendChild(codeHost);
      await codeHost._ready;
      switching = false;
      if (disposed) return;
      if (!codeHost._codeView) {   // the bundle is missing or the file is too heavy: nothing to edit with
        codeHost._dispose?.(); codeHost.remove(); codeHost = null;
        toast({ type: "error", body: "This file can't be opened in the editor." });
        paint(); repaintDock(); return;
      }
    }
    mode = "edit"; previewHost.hidden = true; codeHost.hidden = false;
    paint(); repaintDock();
    codeHost._focus?.();
  }
  function toPreview() {
    if (codeHost && typeof codeHost._readText === "function") renderPreview(codeHost._readText());   // the unsaved text
    mode = "preview"; previewHost.hidden = false; if (codeHost) codeHost.hidden = true;
    paint(); repaintDock();
    previewHost.focus();
  }
  modeButton.addEventListener("click", () => { if (modeButton.disabled) return; if (mode === "edit") toPreview(); else toEdit(); });

  // Ctrl/Cmd+S in Preview saves the editor's buffer when it is dirty, and never opens the browser's Save Page.
  const onSaveKey = (event) => {
    if (mode !== "preview" || !(event.ctrlKey || event.metaKey) || event.altKey || String(event.key).toLowerCase() !== "s") return;
    event.preventDefault();
    if (codeHost && typeof codeHost._save === "function") codeHost._save();
  };
  host.addEventListener("keydown", onSaveKey);
  tools.addEventListener("keydown", onSaveKey);
  host._beforeClose = () => (codeHost && typeof codeHost._beforeClose === "function" ? codeHost._beforeClose() : true);
  host._focus = () => { if (mode === "edit" && codeHost && codeHost._focus) codeHost._focus(); };
  host._dispose = () => { disposed = true; if (codeHost && codeHost._dispose) codeHost._dispose(); codeHost = null; };
  paint();
  return host;
}

export function initMarkdownEdit() {
  const original = viewerFor("markdown");
  if (!original || typeof original.build !== "function") return;
  registerCoreViewer({ kind: "markdown", icon: original.icon, build: buildMarkdown });
}
