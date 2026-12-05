// Side shells in the browser (fork, split panes step 4). A side shell is a plain shell session the engine marks
// `sideOf` its agent session. Here it is never a session of its own: its events are taken before the store (no
// sidebar row, never selectable), and it lives as a client-built tab in its agent session's pane — like Files —
// whose body is its own small xterm streaming through a transport side slot.
//
// Slots follow visibility: a side shell takes a free slot (side1..side3) while its tab body is on screen and
// releases it when hidden, keeping its xterm and resyncing via snapshot when shown again.
//
// Plain by design. Keys typed in a side shell go to that shell only and stop at its host element, so the agent
// terminal's hotkeys, draft tray, attachments, // prompts, Trim & Copy and the mobile composer never see them.
// Shared on purpose: the window-level group shortcuts (Ctrl+Alt+\ . `, which listen before anything else),
// Ctrl+F search over the shell's own scrollback, and copy. No plugin hotkey fires here: dictation types into the
// agent terminal's draft (its composer is anchored to the agent terminal), so from a side shell it would land in the
// wrong place. Its chord is swallowed with a short toast; every other key goes to the shell.
import { store } from "./store.js";
import { send, setEventInterceptor } from "./ws.js";
import { copyText, debounce } from "./util.js";
import { isTerminalReply } from "./terminal-replies.js";
import { FONT_FAMILY, FONT_SIZE, LINE_HEIGHT, FOCUS_REPORTS, cellSize, clampCols, clampRows } from "./terminal-shared.js";
import { appliedXterm } from "./terminal-themes.js";
import { onTheme, resolvedTheme } from "./theme.js";
import { openWorkspaceTab, dropWorkspaceTab } from "./ui/content-dock.js";
import { toast } from "./ui/toast.js";
import { subscribe as subscribeSlot, slotsSupported, onSlotsReady, SIDE_SLOTS } from "./terminal-slots.js";
import { registerTabMenuRows, onAfterRender } from "./fork-groups.js";
import { registerAction } from "./ui/action-registry.js";
import { mountTerminalSearch } from "./ui/terminal-search.js";
import { hotkeyOwner } from "./ui/hotkeys.js";
import { handleCopyKey, isAltGraph, isComposingKey, FIXED_CHORDS, chordLabel } from "./fork-keys.js";

export const MAX_SIDE_SHELLS = 4;              // per agent session; the engine enforces the same cap
const OPEN_WINDOW_MS = 15000;

const shells = new Map();                      // shell session id -> record
const opening = new Map();                     // parent id -> time the user asked for a shell
const gone = new Set();                        // closed side shells whose last events may still arrive

const tabId = (shell) => "workspace:$core/shell:" + shell.id;
const liveShellsOf = (parentId) => [...shells.values()].filter((shell) => shell.parent === parentId && shell.live);
const SHORTCUT = chordLabel(FIXED_CHORDS.sideShell);
let headerButton = null;

// Whether `parentId` can take another side shell now. Every entry point (button, menus, shortcut) asks this.
function canOpenFor(parentId) {
  const parent = store.sessions.get(parentId);
  return !!parent && parent.live !== false && store.connected && slotsSupported() && liveShellsOf(parentId).length < MAX_SIDE_SHELLS;
}

export function initSideShells() {
  setEventInterceptor(interceptSideShell);
  registerTabMenuRows((entry) => {
    const parent = store.sessions.get(entry && entry.sid);
    if (!parent || parent.live === false || !slotsSupported()) return [];
    return [{ label: "Open a side shell", title: "Open a side shell (" + SHORTCUT + ")", disabled: !canOpenFor(parent.id), onSelect: (ctl) => { ctl.close(); openSideShell(parent.id); } }];
  });
  // Ctrl+Alt+` opens a side shell for the selected session. Physical key, never with AltGr.
  window.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || !e.altKey || e.metaKey || e.shiftKey || e.code !== "Backquote") return;
    if (e.getModifierState && e.getModifierState("AltGraph")) return;
    const parent = store.active();
    if (!parent || parent.live === false || !slotsSupported()) return;
    e.preventDefault(); e.stopPropagation();
    openSideShell(parent.id);
  }, true);
  initEntryPoints();
  onAfterRender(syncSlots);
  onSlotsReady(syncSlots);
  // A side terminal wears its agent session's theme, and follows it when the theme or app mode changes.
  const retheme = () => { for (const shell of shells.values()) if (shell.term) { try { shell.term.options.theme = appliedXterm(shell.parent); } catch {} } };
  onTheme(retheme); store.on("config", retheme);
  store.on("session:remove", (id) => { for (const shell of [...shells.values()]) if (shell.parent === id) forget(shell); });
}

// The tab menu row and the shortcut need a tab strip or a known key. A session with nothing open beside its
// terminal has no strip at all (content-dock hides an empty one), so two entry points don't depend on it: a
// button in the session header, and a row in the sidebar session menu. The row is a host action in the
// "session.menu" placement, the same surface plugins use, so the core menu file stays untouched.
function initEntryPoints() {
  const actions = typeof document !== "undefined" && document.querySelector(".th-actions");
  if (actions && !document.getElementById("th-side-shell")) {
    headerButton = document.createElement("button");
    headerButton.type = "button"; headerButton.id = "th-side-shell"; headerButton.className = "th-side-shell";
    headerButton.setAttribute("aria-label", "Open a side shell");
    headerButton.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/></svg>';
    headerButton.hidden = true;
    // aria-disabled, not disabled: the button stays focusable, so a keyboard or screen-reader user still hears why.
    headerButton.addEventListener("click", () => { const parent = store.active(); if (parent && canOpenFor(parent.id)) openSideShell(parent.id); });
    // Beside Files: both open a tab in this session's pane.
    const files = document.getElementById("th-files");
    actions.insertBefore(headerButton, (files && files.parentNode === actions ? files.nextElementSibling : actions.firstElementChild) || null);
  }
  for (const event of ["active", "session:update", "session:remove", "connection", "reset"]) store.on(event, syncEntryPoints);
  onSlotsReady(syncEntryPoints);
  syncEntryPoints();
  registerAction("clideck-fork", {
    id: "open-side-shell", label: "Open a side shell", placements: ["session.menu"], hasWhen: true,
  }, async (kind, _id, context) => {
    const parentId = context && context.session && context.session.id;
    if (kind === "match-action") return !!parentId && canOpenFor(parentId);
    if (kind !== "run-action" || !parentId || !canOpenFor(parentId)) return false;
    // A throw here would reach the registry's error handler and show as "Plugin client stopped"; it's not a plugin.
    try {
      // The shell opens in its session's pane, so that pane has to be the one on screen.
      if (store.activeId !== parentId) store.select(parentId);
      return openSideShell(parentId);
    } catch (error) {
      toast.warn({ title: "Couldn't open side shell", body: String(error && error.message || error) });
      return false;
    }
  });
}

// Hidden where a side shell can't exist (no session, a dormant one, no slots); disabled while the session is
// at the cap or the engine is away, with the reason in the tooltip.
function syncEntryPoints() {
  if (!headerButton) return;
  const parent = store.active();
  headerButton.hidden = !parent || parent.live === false || !slotsSupported();
  if (headerButton.hidden) return;
  const full = liveShellsOf(parent.id).length >= MAX_SIDE_SHELLS;
  const reason = full ? `limit of ${MAX_SIDE_SHELLS} reached` : !store.connected ? "not connected" : "";
  headerButton.setAttribute("aria-disabled", reason ? "true" : "false");
  // The label carries the reason too: the mobile menu shows aria-label as the row's text, and touch has no tooltip.
  headerButton.setAttribute("aria-label", reason ? `Open a side shell (${reason})` : "Open a side shell");
  headerButton.title = reason ? `Open a side shell — ${reason}` : `Open a side shell (${SHORTCUT})`;
}

export function openSideShell(parentId) {
  if (!canOpenFor(parentId)) return false;
  opening.set(parentId, Date.now());
  send({
    type: "session.create", provider: "shell", sideOf: parentId, cols: 80, rows: 24,
    theme: resolvedTheme(),
    touchUi: window.matchMedia?.("(pointer: coarse)").matches === true,
  });
  return true;
}

// Called by ws.js for every engine event before the store. True when the event belonged to a side shell.
export function interceptSideShell(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.type === "sessions.inventory" && Array.isArray(ev.ids)) {
    const present = new Set(ev.ids);
    for (const shell of [...shells.values()]) if (!present.has(shell.id)) forget(shell);
    return false;
  }
  if (ev.type === "session.create.result" && typeof ev.sideOf === "string" && ev.sideOf) {
    if (ev.success === false) {
      opening.delete(ev.sideOf);
      toast.warn({ title: "Couldn't open side shell", body: ev.error || "Side shell failed to start." });
    }
    return true;
  }
  if (ev.type === "session.created" && typeof ev.sideOf === "string" && ev.sideOf) { gone.delete(ev.sessionId); upsert(ev); return true; }
  if (ev.type === "session.closed" && gone.has(ev.sessionId)) { gone.delete(ev.sessionId); return true; }   // its last word
  const shell = ev.sessionId && shells.get(ev.sessionId);
  if (!shell) return !!ev.sessionId && gone.has(ev.sessionId);
  if (ev.type === "session.closed") { ended(shell); return true; }
  if (ev.type === "status" && typeof ev.state === "string") shell.status = ev.state;
  return true;                                 // nothing about a side shell reaches the sidebar or the store
}

function upsert(ev) {
  let shell = shells.get(ev.sessionId);
  if (!shell) {
    shell = { id: ev.sessionId, parent: ev.sideOf, name: ev.name || "Shell", live: ev.live !== false, status: "idle",
      node: null, mount: null, term: null, handle: null, sent: "", observer: null };
    shells.set(shell.id, shell);
    syncEntryPoints();
  } else { shell.live = ev.live !== false; shell.name = ev.name || shell.name; syncEntryPoints(); }   // a pause or resume moves the count
  if (!shell.live) {
    // Stopped with the engine (it resumes on start): keep its tab and xterm, give back the slot, and wait.
    // Exited or closed: it goes. A dormant side shell otherwise has no tab in v1 (Reopen is a later step).
    if (ev.resumable === true && shell.tabbed) { release(shell); shell.node?.classList.add("side-term-paused"); return; }
    ended(shell); return;
  }
  shell.node?.classList.remove("side-term-paused");
  const asked = opening.get(shell.parent);
  const foreground = !!asked && Date.now() - asked < OPEN_WINDOW_MS && !shell.tabbed;
  if (foreground) opening.delete(shell.parent);
  showTab(shell, foreground);
}

function showTab(shell, foreground) {
  if (!store.sessions.has(shell.parent)) return;
  if (foreground) shell.focusOnShow = true;    // the keyboard moves in once its body is on screen with a slot
  const opened = openWorkspaceTab(
    "$core",
    { id: "shell:" + shell.id, title: shell.name, beside: true, build: () => buildBody(shell), beforeClose: () => closeTab(shell) },
    { sessionId: shell.parent, title: shell.name, background: !foreground },
  );
  if (!opened) return;
  shell.tabbed = true;
  syncSlots();
}

function buildBody(shell) {
  const node = document.createElement("div");
  node.className = "side-term";
  node.setAttribute("role", "tabpanel");
  node.setAttribute("aria-label", shell.name);
  const mount = document.createElement("div");
  mount.className = "side-term-mount";
  node.appendChild(mount);
  shell.node = node; shell.mount = mount;
  // Keys typed here belong to this shell. Stop them at the host so no document-level handler (the agent
  // terminal's hotkeys, drafts, composer) ever acts on them.
  for (const type of ["keydown", "keyup", "keypress", "beforeinput", "input", "paste"]) node.addEventListener(type, (e) => e.stopPropagation());
  node._focus = () => shell.term?.focus();
  node._beforeClose = () => closeTab(shell);
  node._dispose = () => disposeTerm(shell);
  return node;
}

function createTerm(shell) {
  if (shell.term || !window.Terminal || !shell.mount) return shell.term;
  const term = new window.Terminal({ fontFamily: FONT_FAMILY, fontSize: FONT_SIZE, lineHeight: LINE_HEIGHT, letterSpacing: 0.3,
    cursorStyle: "block", cursorBlink: true, theme: appliedXterm(shell.parent), scrollback: 5000, cols: 80, rows: 24,
    allowProposedApi: true, minimumContrastRatio: 4.5, macOptionIsMeta: true, drawBoldTextInBrightColors: true,
    mouseEventsRequireAlt: true });   // like the main terminal: a plain drag selects text even under a mouse-tracking app
  if (window.Unicode11Addon?.Unicode11Addon) { term.loadAddon(new window.Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = "11"; }
  term.open(shell.mount);
  shell.search = shell.node ? mountTerminalSearch(term, shell.node) : null;   // Ctrl+F searches this shell's own scrollback
  term.attachCustomKeyEventHandler?.((e) => {
    if (e.type !== "keydown") return true;
    // Ctrl+C with a selection (or Ctrl+Shift+C) copies; everything else (F-keys included) goes to the shell.
    if (handleCopyKey(e, term, copyText)) return false;
    // The dictation chord is swallowed, not sent to the shell, with a hint: dictation types into the agent's draft.
    if (!isComposingKey(e) && !isAltGraph(e) && hotkeyOwner(e) === "smart-dictation") {
      e.preventDefault(); e.stopPropagation();
      if (!e.repeat) toast.info({ title: "Dictation", body: "Dictation works in the agent terminal." });
      return false;
    }
    return true;
  });
  term.onData((data) => {
    if (FOCUS_REPORTS.test(data) || isTerminalReply(data)) return;
    if (shell.live) send({ type: "input", sessionId: shell.id, data });
  });
  if (typeof ResizeObserver === "function") {
    shell.observer = new ResizeObserver(debounce(() => { if (visible(shell)) fit(shell, true); }, 90));
    shell.observer.observe(shell.mount);
  }
  shell.term = term;
  return term;
}

const visible = (shell) => !!shell.node && shell.node.isConnected !== false && !!shell.node.parentNode && !shell.node.hidden;

// Fit this shell's own pane. False when it cannot be measured (hidden behind a tab, or not laid out yet).
function fit(shell, sendResize) {
  const term = shell.term, mount = shell.mount;
  if (!term || !mount || !visible(shell) || !(mount.clientWidth > 0) || !(mount.clientHeight > 0)) return false;
  const cell = cellSize(term);
  let scrollbar = 0;
  try { scrollbar = term._core?.viewport?.scrollBarWidth || 0; } catch {}
  const cols = clampCols(Math.floor((mount.clientWidth - scrollbar) / cell.w), 80);
  const rows = clampRows(Math.floor(mount.clientHeight / cell.h), 24);
  if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
  const dims = cols + "x" + rows;
  if (sendResize && shell.handle && shell.sent !== dims) { shell.sent = dims; send({ type: "resize", sessionId: shell.id, cols, rows }); }
  return true;
}

// After every render: release hidden shells first so freed slots are immediately available to visible ones.
function syncSlots() {
  for (const shell of shells.values()) {
    if (shell.live && !visible(shell) && shell.handle) release(shell);
  }
  for (const shell of shells.values()) {
    if (!shell.live || !visible(shell)) continue;
    if (!shell.handle) acquire(shell);
    else fit(shell, true);
  }
}

function acquire(shell) {
  const term = createTerm(shell);
  if (!term) return;
  const used = new Set([...shells.values()].filter((s) => s.handle).map((s) => s.handle.slot));
  const slot = SIDE_SLOTS.find((name) => !used.has(name));
  if (!slot) return;
  shell.handle = subscribeSlot(shell.id, slot, {
    write: (data, _replay, parsed) => term.write(data, parsed),
    reset: () => term.write("\x1bc"),
    fit: () => fit(shell, false),
    size: () => ({ cols: term.cols, rows: term.rows }),
    forgetSize: () => { shell.sent = ""; },
    onSubscribed: (cols, rows, measured) => { shell.sent = measured ? cols + "x" + rows : ""; },
    closed: () => { shell.handle = null; },
  });
  if (shell.handle && shell.focusOnShow) { shell.focusOnShow = false; term.focus(); }
}

function release(shell) {
  if (shell.handle) { shell.handle.unsubscribe(); shell.handle = null; }
}

function disposeTerm(shell) {
  release(shell);
  shell.observer?.disconnect?.();
  shell.observer = null;
  try { shell.search?.dispose(); } catch {}
  shell.search = null;
  try { shell.term?.dispose?.(); } catch {}
  shell.term = null;
  shell.node = null;
  shell.mount = null;
}

function closeTab(shell) {
  if (shell.live && shell.status === "working" && !window.confirm(`${shell.name} is still running something. Close it anyway?`)) return false;
  release(shell);
  send({ type: "session.close", sessionId: shell.id });   // a stopped one is removed too
  forget(shell, false);
  return true;
}

// The shell exited (or its parent closed): its slot, xterm and tab go.
function ended(shell) {
  shell.live = false;
  forget(shell);
}
function forget(shell, dropTab = true) {
  disposeTerm(shell);
  shells.delete(shell.id);
  syncEntryPoints();
  gone.add(shell.id);
  if (gone.size > 64) gone.delete(gone.values().next().value);   // only late events need it; keep it small
  if (dropTab && shell.tabbed) dropWorkspaceTab(shell.parent, tabId(shell));
}

export function __sideShellsForTest() {
  return [...shells.values()].map((shell) => ({ id: shell.id, parent: shell.parent, slot: shell.handle ? shell.handle.slot : null, visible: visible(shell), sent: shell.sent }));
}
