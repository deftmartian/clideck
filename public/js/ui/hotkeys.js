// Central hotkey + clipboard layer (v2 parity for v1 hotkeys.js). Owns the per-terminal key pipeline and a
// capture-phase global dispatcher that future features/plugins register combos into.
//
// Per-terminal pipeline order (matches v1 hotkeys.js:115-158) — the // prompt trigger owns its key window,
// so the terminal-native keys are decided BEFORE it, and the registry catches whatever survives:
//   OSC52 (output) → Ctrl+C-copy → Shift+Enter → clear/Ctrl+K → // interception → registry
import { send } from "../ws.js";
import { pastePayload } from "./paste.js";
import { userInputFrame } from "./user-activity.js";
import { toast } from "./toast.js";
import { store } from "../store.js";
import { handleTerminalKey } from "./prompts.js";
import { handleCopyKey, isAltGraph, isComposingKey } from "../fork-keys.js";   // fork

const registry = new Map();                 // normalized combo → { pluginId, callback }
const MAX_OSC52_BYTES = 512 * 1024;
const MULTILINE_PROVIDERS = new Set(["claude-code", "antigravity"]);
const IS_MAC = /Mac|iPhone|iPad/i.test((typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || "");
export function ctrlVPasteEnabled() {
  try { return localStorage.getItem("clideck.ctrlVPaste") === "true"; } catch { return false; }
}
const writeClipboard = (text) => { try { if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text); } catch {} return null; };

// macOS only binds Cmd+V to native Paste. Guard the asynchronous read against focus/session changes.
async function pasteOnMac(term) {
  const session = store.active(), target = term.textarea, pid = session?.pid;
  if (!session || session.live === false || document.activeElement !== target) return;
  try {
    const text = await navigator.clipboard.readText();
    if (!text || store.active() !== session || session.pid !== pid || session.live === false || document.activeElement !== target) return;
    // Marked at the actual insertion, after the clipboard wait, not only at the shortcut.
    if (session.bracketedPaste ?? term.modes.bracketedPasteMode) send(userInputFrame(session.id, pastePayload(text)));
    else { send(userInputFrame(session.id, "")); term.paste(text); }
  } catch { toast({ type: "error", body: "Could not read the clipboard. Use Cmd+V to paste." }); }
}

// ── combo registry (Cmd ≡ Ctrl) ────────────────────────────────────────────────
// F1 THROUGH F24 — the keys a user may bind BARE, because they do not type: a bare letter or digit shortcut
// would swallow ordinary input. The recorder and this file must agree on that set exactly; if the recorder
// accepts a key the registry spells differently, the shortcut saves and then never fires, which is worse
// than refusing it.
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;
export function isFunctionKey(code) { return FUNCTION_KEY.test(String(code || "")); }
// `code` is the key's PHYSICAL identity and is what the registry is keyed on. An event can arrive without a
// usable one ("" or "Unidentified"); `key` still names a function key, and for F1-F24 the two spellings are
// identical, so the fallback there cannot be ambiguous. It is deliberately NOT a general `key` fallback:
// `key` is layout- and shift-dependent ("A" vs "a" vs "ä") and would make the registry unkeyable.
export function hotkeyCodeFromEvent(e) {
  const code = String((e && e.code) || "");
  if (code && code !== "Unidentified") return code;
  const key = String((e && e.key) || "");
  return isFunctionKey(key) ? key : code;
}
function normalizeEvent(e) {
  const parts = [];
  // Fork: Cmd is folded into Ctrl on a Mac only. Elsewhere Meta is the Super key, which must not trigger Ctrl chords.
  if (e.ctrlKey || (IS_MAC && e.metaKey)) parts.push("Ctrl");
  if (!IS_MAC && e.metaKey) parts.push("Meta");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(hotkeyCodeFromEvent(e));
  return parts.join("+");
}
// Normalize a user combo string ("Alt+Ctrl+F4" / "Cmd+K") into canonical e.code form ("Ctrl+Alt+F4" / "Ctrl+KeyK").
function normalizeCombo(combo) {
  const parts = String(combo).split("+").map((p) => p.trim()).filter(Boolean);
  let key = parts[parts.length - 1] || "";
  if (/^f\d+$/i.test(key)) key = key.toUpperCase();
  else if (/^[a-z]$/i.test(key)) key = "Key" + key.toUpperCase();
  else if (/^[0-9]$/.test(key)) key = "Digit" + key;
  else if (key.toLowerCase() === "escape") key = "Escape";
  else if (key.toLowerCase() === "space") key = "Space";
  else if (key.toLowerCase() === "enter") key = "Enter";
  else if (key.toLowerCase() === "tab") key = "Tab";
  const mods = [];
  for (const p of parts.slice(0, -1)) {
    const l = p.toLowerCase();
    if (l === "ctrl" || l === "cmd" || l === "meta") mods.push("Ctrl");
    else if (l === "alt") mods.push("Alt");
    else if (l === "shift") mods.push("Shift");
  }
  const sorted = ["Ctrl", "Alt", "Shift"].filter((m) => mods.includes(m));
  sorted.push(key);
  return sorted.join("+");
}
function isRecorder(t) { return !!t && !!(t.closest && t.closest("[data-hotkey-recorder]")); }
function isInput(t) { return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable || isRecorder(t)); }
// Fork: terminals (the main one and side shells) run their own key pipeline, which dispatches in its own order.
function inTerminal(t) { return !!t && !!(t.closest && t.closest(".xterm")); }
// Chords the code editor and text fields own. A registered hotkey never takes these, whatever the plugin asked for.
const EDITING_LETTERS = new Set(["KeyA", "KeyC", "KeyV", "KeyX", "KeyZ", "KeyY", "KeyS", "KeyF", "KeyH", "KeyG", "KeyD"]);
// Fork: from a text field only a chord with a modifier, or a function key, may fire; typing keys never do.
function firesFromInput(e, norm) {
  if (isRecorder(e.target)) return false;
  const ctrl = e.ctrlKey || (IS_MAC && e.metaKey), meta = !IS_MAC && e.metaKey;
  if (!ctrl && !e.altKey && !meta && !isFunctionKey(hotkeyCodeFromEvent(e))) return false;
  if (IS_MAC && e.altKey && !ctrl && !isFunctionKey(hotkeyCodeFromEvent(e))) return false;   // Option+letter types a character
  if (/^Ctrl(\+Shift)?\+/.test(norm) && !norm.includes("Alt") && EDITING_LETTERS.has(norm.split("+").pop())) return false;
  return true;
}
// A held key must not fire again, a composition or AltGr keystroke is text, not a chord.
function dispatch(e, allowed) {
  if (isComposingKey(e) || isAltGraph(e)) return true;
  const norm = normalizeEvent(e), entry = registry.get(norm);
  if (!entry || (allowed && !allowed.has(entry.pluginId))) return true;
  if (e.repeat) { e.preventDefault(); e.stopPropagation(); return false; }   // swallowed (a held F5 must not reload), never re-fired
  e.preventDefault(); e.stopPropagation();
  entry.callback(e);
  return false;
}
// Fork: lets a side shell fire only the hotkeys of the named plugins (the dictation key), not the whole registry.
// Returns false when the key was handled.
export function dispatchHotkeyFor(e, pluginIds) {
  if (!e || e.type !== "keydown" || !firesFromInput(e, normalizeEvent(e))) return true;
  return dispatch(e, new Set(pluginIds));
}

// Catch registered combos OUTSIDE a terminal, always letting a bare Ctrl+K pass (shell). Fork: text fields are no
// longer skipped outright, so the dictation key works in the code editor, the composer and the search bar.
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("keydown", (e) => {
    if (inTerminal(e.target)) return;
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "KeyK") return;
    if (isInput(e.target) && !firesFromInput(e, normalizeEvent(e))) return;
    dispatch(e);
  }, true);
}

export function registerHotkey(pluginId, combo, callback) {
  const norm = normalizeCombo(combo);
  const existing = registry.get(norm);
  if (existing) {                                        // duplicate: warn, first registration wins
    if (typeof console !== "undefined") console.warn(`[hotkeys] "${norm}" already registered by ${existing.pluginId}, ignoring ${pluginId}`);
    return false;
  }
  registry.set(norm, { pluginId, callback });
  return true;
}
export function hotkeyComboFromEvent(event) { return normalizeEvent(event); }
export function hotkeyConflict(combo, pluginId) {
  const norm = normalizeCombo(combo), entry = registry.get(norm);
  return entry && entry.pluginId !== pluginId ? { combo: norm, pluginId: entry.pluginId } : null;
}
export function unregisterHotkey(pluginId, combo) {
  const norm = normalizeCombo(combo);
  const entry = registry.get(norm);
  if (entry && entry.pluginId === pluginId) registry.delete(norm);
}
export function unregisterAllForPlugin(pluginId) {
  for (const [combo, entry] of registry) if (entry.pluginId === pluginId) registry.delete(combo);
}

// ── OSC 52 → system clipboard ───────────────────────────────────────────────────
// A terminal program writing `\x1b]52;c;<base64>\x07` gets its payload copied. Queries ('?') and
// oversized payloads are ignored (v1 hotkeys.js:88-110).
export function decodeOsc52(data) {
  const parts = String(data || "").split(";");
  if (parts.length < 2) return "";
  const encoded = parts.slice(1).join(";").trim();
  if (!encoded || encoded === "?" || encoded.length > MAX_OSC52_BYTES) return "";
  try {
    const binary = atob(encoded);
    return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  } catch { return ""; }
}
function attachClipboardOscHandler(term, isReplaying) {
  if (!term.parser || !term.parser.registerOscHandler) return;
  term.parser.registerOscHandler(52, (data) => {
    // History restores terminal pixels, never terminal side effects. The write counter stays active until
    // xterm's parse callback, so overlapping async replay writes cannot reopen the clipboard path early.
    if (isReplaying && isReplaying()) return true;
    const text = decodeOsc52(data);
    if (!text) return false;
    const p = writeClipboard(text);
    return p ? p.then(() => true, () => false) : false;
  });
}

// ── per-terminal key pipeline ────────────────────────────────────────────────────
// getProvider() returns the CURRENT active session's provider id (the pane is shared across sessions in v2,
// so Shift+Enter's claude-code scoping is resolved live, not captured at attach time).
export function attachToTerminal(term, getProvider, isReplaying) {
  attachClipboardOscHandler(term, isReplaying);
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;

    // Let the browser deliver its native paste event to the existing terminal paste handler.
    // Non-Mac keeps native focus/permission handling; Mac needs an explicit clipboard read.
    if (!e.isComposing && e.keyCode !== 229 && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "KeyV" && ctrlVPasteEnabled()) {
      if (IS_MAC) { e.preventDefault(); pasteOnMac(term); }
      return false;
    }

    // 1. Ctrl+C copies a selection instead of sending SIGINT — ONLY when a selection exists; otherwise it
    //    passes through untouched so ^C still interrupts the shell (v1 :117-128). Fork: the selection is cleared
    //    after the copy so a second Ctrl+C interrupts, and Ctrl+Shift+C always copies and is cancelled.
    if (handleCopyKey(e, term, writeClipboard)) return false;

    // 2. Shift+Enter → CSI-u multiline newline for Claude-compatible input screens (others keep plain Enter).
    if (e.key === "Enter" && e.shiftKey && !isComposingKey(e) && !e.ctrlKey && !e.altKey && !e.metaKey && getProvider && MULTILINE_PROVIDERS.has(getProvider())) {
      e.preventDefault();
      term.input("\x1b[13;2u");
      return false;
    }

    // 3. Clear scrollback: Cmd+K (mac) / Ctrl+Shift+K (win/linux) — a distinct combo from bare Ctrl+K (Increment 1).
    if (e.code === "KeyK" && !isComposingKey(e)) {   // fork: physical key, like every other binding
      const clear = IS_MAC ? (e.metaKey && !e.ctrlKey && !e.altKey) : (e.ctrlKey && e.shiftKey && !e.altKey);
      if (clear) { e.preventDefault(); term.clear(); return false; }
    }
    // 4. Ctrl+K protection: a bare Ctrl+K reaches the shell as \x0b, never shadowed by the clear (v1 :144-153).
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "KeyK") {
      e.preventDefault();
      term.input("\x0b");
      return false;
    }

    // 5. The // prompt trigger owns its key window next (opens/captures the dropdown).
    if (handleTerminalKey(e) === false) return false;

    // 6. Whatever survives → the registered-combo dispatcher.
    return dispatch(e);
  });
}
