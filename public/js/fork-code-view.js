// Fork: the code view. Replaces the core `text` viewer with a CodeMirror 6 view for files in a recognised
// language (matched by file name, so `--stdin --kind text --name foo.py` highlights too). CodeMirror lives in a
// separate, code-split bundle (tools/code-editor-entry.js -> /vendor/code/core.js plus one chunk per language)
// that is imported lazily on the first such preview. Nothing under public/js imports an npm package, so this
// module loads in the plain-Node fake-DOM tests.
//
// The view falls back to the core renderText (the exact behaviour before this module) when the bundle cannot
// load, no language matches, any line is over ~10k characters or the file is over ~5 MB. `.txt` and `.log`
// never leave renderText. Read-along and "read this tab" take the document text from `node._readText`, because
// CodeMirror renders only the lines on screen.
import { h } from "./util.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { renderText } from "./ui/content-renderers.js";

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

function buildCode(item, report) {
  const host = h("div", "cd-code");
  host.appendChild(h("div", "cd-loading", "Loading…"));
  let controller = null, disposed = false;
  host._dispose = () => { disposed = true; if (controller) { try { controller.destroy(); } catch {} controller = null; } };
  const plain = (text) => { host.className = "cd-render"; host._readText = undefined; host._codeView = undefined; host.replaceChildren(renderText(text)); };

  const textPromise = fetch(item.url).then((r) => { if (r.ok === false) throw new Error("HTTP " + r.status); return r.text(); });
  const bundlePromise = loadBundle().catch(() => null);
  Promise.all([textPromise, bundlePromise]).then(async ([text, bundle]) => {
    if (disposed) return;
    if (!bundle || typeof bundle.openView !== "function" || heavyReason(text) || !bundle.matchLanguage(item.name)) { plain(text); return; }
    const parent = h("div", "cv-editor");
    const meta = h("div", "cv-meta");
    const label = h("span", "cv-lang");
    const note = h("span", "cv-note"); note.textContent = "Read-only";
    meta.append(label, note);
    host.replaceChildren(meta, parent);
    try { controller = await bundle.openView({ parent, doc: text, name: item.name }); }
    catch { if (!disposed) plain(text); return; }
    if (disposed) { controller.destroy(); controller = null; return; }
    label.textContent = controller.language + " \u00b7 " + lineWord(controller.lines());
    host._readText = () => controller.text();
    host._codeView = controller;
  }).catch((error) => {
    if (disposed) return;
    const box = h("div", "cd-error"); box.setAttribute("role", "alert");
    box.textContent = "Couldn\u2019t load this content" + (error && error.message ? " \u2014 " + error.message : ".");
    host.replaceChildren(box);
    report("Couldn\u2019t load this " + (item.kind || "content") + " preview" + (error && error.message ? ": " + error.message : "."));
  });
  return host;
}

export function initCodeView() {
  const original = viewerFor("text");
  if (!original || typeof original.build !== "function") return;
  registerCoreViewer({
    kind: "text", icon: original.icon,
    build: (item, fail) => (PLAIN_TEXT.test(String(item.name || "")) ? original.build(item, fail) : buildCode(item, fail)),
  });
}
