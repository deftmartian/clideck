// Fork: keyboard helpers shared by the terminals, the hotkey dispatcher, Settings and the tooltips.
// Deliberately free of other app imports so every terminal (main and side shells) can use it.
//
// Chords are written in the registry's canonical form: modifiers in Ctrl, Alt, Shift order, then the physical
// key (`e.code`). "Ctrl" means Cmd on a Mac.

export const IS_MAC = /Mac|iPhone|iPad/i.test((typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || "");

// Fixed fork chords. They are listed here only so tooltips and the docs read from one place; the handlers that
// act on them live in fork-groups.js and fork-side-terminal.js.
export const FIXED_CHORDS = Object.freeze({
  split: "Ctrl+Alt+Backslash",
  nextGroup: "Ctrl+Alt+Period",
  sideShell: "Ctrl+Alt+Backquote",
  search: "Ctrl+KeyF",
  files: "Ctrl+Alt+KeyE",
  fileSearch: "Ctrl+Alt+KeyP",
});

// Defaults for the remappable core bindings. They sit on the Ctrl+Alt layer, off bare function keys, which
// terminal programs (htop, mc, vim) use, and away from GNOME, Firefox, Chromium and readline defaults.
export const TRIM_COPY_DEFAULT = "Ctrl+Alt+KeyX";
const TRIM_COPY_KEY = "clideck.trimCopyShortcut";

const SYMBOLS = { Backquote: "`", Backslash: "\\", Period: ".", Comma: ",", Slash: "/", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'" };

// "Ctrl+Alt+KeyX" -> "Ctrl+Alt+X" (Mac: ⌘⌥X). The text shown in tooltips and Settings.
export function chordLabel(combo) {
  if (!combo) return "";
  const parts = String(combo).split("+").filter(Boolean);
  const shown = parts.map((part) => {
    if (part === "Ctrl") return IS_MAC ? "⌘" : "Ctrl";
    if (part === "Alt") return IS_MAC ? "⌥" : "Alt";
    if (part === "Shift") return IS_MAC ? "⇧" : "Shift";
    return SYMBOLS[part] || part.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Arrow/, "");
  });
  return shown.join(IS_MAC ? "" : "+");
}
// `Name (Ctrl+Alt+X)`, or just the name when the binding is cleared.
export function withChord(name, combo) { const label = chordLabel(combo); return label ? `${name} (${label})` : name; }

// ── Trim & Copy binding (stored per browser; absent means the default, "" means cleared) ──────────
const listeners = new Set();
// A stored chord must be one the recorder could have produced: a function key, or a key with Ctrl or Alt. A
// hand-edited backup holding a bare letter would otherwise swallow typing in the terminal.
export function isValidChord(combo) {
  const parts = String(combo || "").split("+");
  const key = parts.pop();
  if (!key || !/^(Key[A-Z]|Digit\d|F([1-9]|1[0-9]|2[0-4])|[A-Z][A-Za-z0-9]*)$/.test(key) || parts.some((m) => !["Ctrl", "Alt", "Shift"].includes(m))) return false;
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(key) || parts.includes("Ctrl") || parts.includes("Alt");
}
export function trimCopyShortcut() {
  try {
    const stored = localStorage.getItem(TRIM_COPY_KEY);
    return stored === null ? TRIM_COPY_DEFAULT : stored === "" || isValidChord(stored) ? stored : TRIM_COPY_DEFAULT;
  } catch { return TRIM_COPY_DEFAULT; }
}
export function setTrimCopyShortcut(combo) {
  try { localStorage.setItem(TRIM_COPY_KEY, String(combo || "")); } catch { return false; }
  for (const fn of [...listeners]) { try { fn(trimCopyShortcut()); } catch {} }
  return true;
}
export function onTrimCopyShortcut(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// ── Copy chords for a terminal ─────────────────────────────────────────────────────────────────
// Ctrl+C copies only while something is selected, and clears the selection so a second Ctrl+C reaches the
// program as ^C. Ctrl+Shift+C always copies and is always cancelled (the browser's default is the DevTools
// element picker); it keeps the selection, like other Linux terminals. Never during IME composition.
// Returns true when the key was handled and xterm must not process it.
// Runs `write(text)` (sync or async; a throw, a rejection or a `false` result is a failed copy) and calls `done`
// after a successful one.
function copy(write, text, done) {
  let result;
  try { result = write(text); } catch { return; }
  if (result && typeof result.then === "function") result.then((ok) => { if (ok !== false && done) done(); }, () => {});
  else if (result !== false && done) done();
}
export function handleCopyKey(e, term, write) {
  if (!e || e.type !== "keydown" || e.isComposing || e.keyCode === 229) return false;
  if (e.code !== "KeyC" || !e.ctrlKey || e.metaKey || e.altKey) return false;
  const selected = !!(term.hasSelection && term.hasSelection());
  if (e.shiftKey) {
    e.preventDefault();
    const text = selected && term.getSelection ? term.getSelection() : "";
    if (text) copy(write, text);
    return true;
  }
  if (!selected) return false;
  e.preventDefault();
  const text = term.getSelection ? term.getSelection() : "";
  // The selection is cleared only once the copy worked: a failed copy must not lose it, or the next Ctrl+C
  // would reach the program as ^C with nothing on the clipboard.
  if (text) copy(write, text, () => { if (term.clearSelection) term.clearSelection(); });
  else if (term.clearSelection) term.clearSelection();
  return true;
}

export const isAltGraph = (e) => !!(e && e.getModifierState && e.getModifierState("AltGraph"));
export const isComposingKey = (e) => !!(e && (e.isComposing || e.keyCode === 229));

// ── Which page-level hotkeys may fire where ──────────────────────────────────────────────────────
export const isRecorder = (t) => !!t && !!(t.closest && t.closest("[data-hotkey-recorder]"));
// Terminals run their own key pipeline (the main one dispatches the registry itself; a side shell fires no plugin
// hotkeys), so the page-level dispatcher leaves them, and a side shell's own search field, alone.
export const inTerminal = (t) => !!t && !!(t.closest && t.closest(".xterm, .side-term"));
// The chords a text field owns. A registered hotkey never takes these from a field, whatever a plugin asked for.
const EDITING_LETTERS = new Set(["KeyA", "KeyC", "KeyV", "KeyX", "KeyZ", "KeyY", "KeyS", "KeyF", "KeyH", "KeyG", "KeyD"]);
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;
// From a text field (the code editor, the composer, the search bar) only a chord with Ctrl, Alt or Meta, or a
// function key, may fire a registered hotkey; typing keys never do. `norm` is the registry spelling of the event
// and `code` its hotkey code (both from hotkeys.js).
export function firesFromTextField(e, norm, code) {
  if (isRecorder(e.target)) return false;
  const fkey = FUNCTION_KEY.test(String(code || ""));
  const ctrl = e.ctrlKey || (IS_MAC && e.metaKey), meta = !IS_MAC && e.metaKey;
  if (!ctrl && !e.altKey && !meta && !fkey) return false;
  if (IS_MAC && e.altKey && !ctrl && !fkey) return false;   // Option+letter types a character
  if (/^Ctrl(\+Shift)?\+/.test(norm) && !norm.includes("Alt") && EDITING_LETTERS.has(norm.split("+").pop())) return false;
  return true;
}
