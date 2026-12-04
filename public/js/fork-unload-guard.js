// Fork: warn before the page unloads while any session is live. Ctrl+W is reserved by the browser (it is also
// delete-word in shells, Claude Code and Codex), so a stray press would silently drop this tab; the confirm turns
// that into a choice. Sessions keep running in the engine either way. The code view's unsaved-edits guard is
// separate and keeps working.
import { store } from "./store.js";
import { isDesktop } from "./ui/desktop.js";

export function hasLiveSessions() {
  for (const session of store.sessions.values()) if (session && session.live !== false && !session.closed) return true;
  return false;
}

export function initUnloadGuard() {
  if (typeof window === "undefined" || !window.addEventListener) return;
  window.addEventListener("beforeunload", (event) => {
    if (isDesktop() || !hasLiveSessions()) return;   // the desktop shell owns its own close handling
    event.preventDefault();
    event.returnValue = "";
  });
}
