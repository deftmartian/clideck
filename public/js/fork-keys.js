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
export function trimCopyShortcut() {
  try { const stored = localStorage.getItem(TRIM_COPY_KEY); return stored === null ? TRIM_COPY_DEFAULT : stored; } catch { return TRIM_COPY_DEFAULT; }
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
export function handleCopyKey(e, term, write) {
  if (!e || e.type !== "keydown" || e.isComposing || e.keyCode === 229) return false;
  if (e.code !== "KeyC" || !e.ctrlKey || e.metaKey || e.altKey) return false;
  const selected = !!(term.hasSelection && term.hasSelection());
  if (e.shiftKey) {
    e.preventDefault();
    const text = selected && term.getSelection ? term.getSelection() : "";
    if (text) write(text);
    return true;
  }
  if (!selected) return false;
  e.preventDefault();
  const text = term.getSelection ? term.getSelection() : "";
  if (text) write(text);
  if (term.clearSelection) term.clearSelection();
  return true;
}

export const isAltGraph = (e) => !!(e && e.getModifierState && e.getModifierState("AltGraph"));
export const isComposingKey = (e) => !!(e && (e.isComposing || e.keyCode === 229));
