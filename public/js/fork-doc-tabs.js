// Fork: the click model for documents opened from Files, like VS Code's preview tab.
//
//   single click  select the file and open it in the session's one reusable preview tab (italic); the next
//                 single click replaces it
//   double click  (or Enter) open it and pin it; so does any edit in the tab, or double-clicking the tab
//
// Text and code files open already editable; Markdown opens in Preview with Edit one click away (see
// fork-markdown-edit.js); everything else keeps its viewer. The engine knows nothing of previews: the choice
// rides on a client-side intent recorded at click time and matched when that file's content.show arrives
// (the engine keys a document by its file name, so the intent does too). A replayed document never matches
// one, so after a reload every tab is a pinned tab.
import { store } from "./store.js";
import { send } from "./ws.js";
import { toast } from "./ui/toast.js";
import { allDocumentItems, closeDocument, dockItems, onPresent, repaintDock, showDocument } from "./ui/content-dock.js";

const INTENT_MS = 15000;
const intents = new Map();   // "<session>\0<file name>" -> { path, preview, at }
const base = (path) => String(path || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop();
const keyOf = (sid, name) => sid + "\0" + name;

// A single click that fails (a binary, an unreadable file) is not an error worth a toast: Files says so in its
// status line instead. Double-click, Enter and Open stay loud.
const quietFailure = new Set();
export function onQuietFailure(fn) { quietFailure.add(fn); return () => quietFailure.delete(fn); }
export function isQuietOpen(sid, path) {
  const intent = intents.get(keyOf(sid, base(path)));
  return !!intent && intent.preview && intent.path === path;
}

export function pinDocument(item) {
  if (item && item.preview) { item.preview = false; repaintDock(); }
}

// Open `path` for the session: in the preview tab, or pinned. A file that is already open is brought forward.
// `name` is what the engine will call the document: a symlink is keyed by its target's name, not its own.
export function openFile(sid, path, { pin = false, name = base(path) } = {}) {
  const open = dockItems(sid).find((item) => item.sourcePath === path);
  if (open) { if (pin) pinDocument(open); showDocument(sid, open.id); return true; }
  // The engine keeps one document per file name and would replace a same-named one underneath unsaved text.
  const clash = dockItems(sid).find((item) => item.name === name && item.dirty);
  if (clash) {
    toast.info({ title: "Unsaved changes in " + name, body: "Save or close the open " + name + " before opening another file with the same name." });
    return false;
  }
  const key = keyOf(sid, name), pending = intents.get(key);
  if (pending && pending.path === path && Date.now() - pending.at < INTENT_MS) { if (pin) pending.preview = false; return true; }
  // `retire`: a click replaces the preview tab even if a double-click pins the new document before it arrives.
  intents.set(key, { path, preview: !pin, retire: !pin, at: Date.now() });
  send({ type: "content.open", sessionId: sid, path, split: true });   // beside Files, so Files stays on screen
  return true;
}

// Documents showing `path` or anything under it (a folder being renamed, moved or deleted), in EVERY session: two
// sessions in one folder can hold the same file, and one session's delete would strand the other's unsaved text.
export function documentsUnder(_sid, path) {
  const prefix = String(path).replace(/[\\/]+$/, "") + "/";
  return allDocumentItems().filter((item) => item.sourcePath && (item.sourcePath === path || item.sourcePath.startsWith(prefix)));
}
export const dirtyDocumentUnder = (sid, path) => documentsUnder(sid, path).find((item) => item.dirty) || null;
export function closeDocumentsUnder(sid, path) { for (const item of documentsUnder(sid, path)) closeDocument(item.sessionId || sid, item.id); }

export function initDocTabs() {
  onPresent((item, ev) => {
    const key = keyOf(ev.sessionId, ev.name), intent = intents.get(key);
    let mine = null;
    if (intent && ev.replay !== true && ev.reportErrors !== true && Date.now() - intent.at < INTENT_MS) {   // an agent's show is never mine
      mine = intent; intents.delete(key);
    }
    // Set for every document, so a tab swapped in place by an agent's show does not stay a preview.
    item.preview = !!mine && mine.preview;
    item.edit = !!mine && ev.kind === "text";
    if (!mine || !mine.retire) return;   // a pinned open (Enter, Open) leaves the preview tab alone
    // The new document is placed and drawn by the caller; retire the tab it supersedes just after.
    queueMicrotask(() => {
      for (const other of dockItems(ev.sessionId)) if (other !== item && other.preview && !other.dirty) closeDocument(ev.sessionId, other.id);
    });
  });
  store.on("content:openFailed", (sid, error) => {
    const path = String((error && error.path) || "");
    const key = keyOf(sid, base(path));
    const intent = intents.get(key);
    if (intent && intent.path === path) {
      intents.delete(key);
      if (intent.preview) for (const fn of quietFailure) fn(sid, path, (error && error.message) || "Couldn't open this file.");
    }
  });
}
