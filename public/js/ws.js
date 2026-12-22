import { connectionStatus, diagnoseConnection } from './connection-status.js';
import { FORK_PROTOCOL } from './terminal-shared.js';
import { xhrUpload } from './xhr-upload.js';
import { isTouchUiEnabled } from './touch-ui.js';
// WebSocket transport. Connects back to whatever host:port served the page
// (4100, or a side port like 4123), so it works wherever the engine runs.
import { handleTerminalFrame, resumeTerminal, suspendTerminal, disconnectTerminalStream } from "./terminal-stream.js";
import { providerOf } from "./providers-ui.js";
import { store } from "./store.js";
import { resolvedTheme } from "./theme.js";
import { toast } from "./ui/toast.js";

// Fork: one hook sees each engine event before the store (side shells take theirs).
let eventInterceptor = null;
export function setEventInterceptor(fn) { eventInterceptor = typeof fn === "function" ? fn : null; }

let ws = null;
let retry = null;
let transcriptRequested = false;
let diagnostic = null;

// ── Offline send-queue (§U, v1 state.js:17-65) ──────────────────────────────────
// While the socket is down for ORDINARY offline (not the stale-engine state — a stale engine 1003-closes our
// controls, so replaying into it is pointless), queue user ACTIONS and flush them in order on reconnect.
// Keystrokes ('input') and 'resize' are NEVER queued — replaying stale keystrokes is wrong; they're dropped.
// config.update coalesces into a single entry (newest keys win, position preserved) so a burst of edits made
// offline lands as one write. Capped; past the cap the newest action is dropped with a one-time toast.
const QUEUEABLE = new Set([
  "session.create", "session.close", "session.resume", "session.rename", "session.setProject",
  "session.restart", "session.update", "session.mute", "session.readAloud", "project.open", "project.delete", "config.update",
  "dirs.list", "dirs.mkdir",
  // Closing a document is a user action like any other, and "closed stays closed" does not acquire an
  // exception because the socket happened to be down. Dropped here, the close is lost and the engine replays
  // the document on reconnect — the exact symptom this is fixing. Each close carries its own contentId and
  // only config.update coalesces, so two offline closes stay two closes.
  "content.close",
]);
const MAX_QUEUE = 200;
let queue = [];            // offline actions, in issue order
let queuedConfig = null;   // the single coalesced config.update entry (also referenced inside `queue`)
let overflowed = false;
let overflowToast = null;

// Returns true when the action was queued, false when it was dropped.
function enqueue(obj) {
  const t = obj && obj.type;
  if (stale || !QUEUEABLE.has(t)) return false;      // stale engine → drop (can't process); input/resize/unknown → drop
  if (t === "config.update") {                        // coalesce to one entry, newest keys win, keep its slot
    if (queuedConfig) { queuedConfig.config = { ...queuedConfig.config, ...(obj.config || {}) }; return true; }
    queuedConfig = { type: "config.update", config: { ...(obj.config || {}) } };
    queue.push(queuedConfig);
    return true;
  }
  if (queue.length >= MAX_QUEUE) {                     // sane cap — drop the newest + warn once
    if (!overflowed) { overflowed = true; overflowToast = toast.warn({ id: "queue-full", title: "Too many offline changes", body: "Some queued actions were dropped — reconnect to sync.", duration: 0 }); }
    return false;
  }
  queue.push(obj);
  return true;
}
function flushQueue() {
  overflowed = false;
  overflowToast?.dismiss(); overflowToast = null;   // the warning is sticky; it is stale once we are back
  if (!queue.length) return;
  const pending = queue; queue = []; queuedConfig = null;
  for (const m of pending) if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}
// Observability for tests: the queued action types (in order) + the coalesced config patch.
export function pendingQueue() { return queue.map((m) => ({ ...m })); }

// Stale-engine guard: an OUTDATED engine 1003-closes the socket the instant we send a control it doesn't
// understand ('unknown control message'). Left alone that becomes a silent reconnect CHURN (each open
// replays every session and asks for the config again, forever). So we watch socket lifetimes: HEALTHY_MS+ = a real
// connection; several sub-HEALTHY_MS closes in a row = the engine is stale → stop churning, keep the last UI,
// back off, and show a banner. A socket that survives >HEALTHY_MS clears it and a clean reconnect resumes.
const HEALTHY_MS = 2000;
const STALE_AFTER = 3;
const RETRY_MS = 1500, STALE_RETRY_MS = 4000;
const STALE_MSG = "Engine is outdated or unreachable — restart the engine (node src/server.js) and refresh.";
let openedAt = 0, fastCloses = 0, stale = false, healthyT = null;

const attachmentReceipts = new Map();
let attachmentSequence = 0;
export function sendAttachmentInput(message, onResult) {
  const requestId = `attachment-${++attachmentSequence}`;
  const timer = setTimeout(() => finish(false, 'Delivery is uncertain. Check the terminal before sending again.'),10000);
  function finish(ok, error) { clearTimeout(timer); attachmentReceipts.delete(requestId); onResult(ok,error); }
  attachmentReceipts.set(requestId,finish);
  if (!send({...message,requestId})) { clearTimeout(timer); attachmentReceipts.delete(requestId); return false; }
  return true;
}

// 'sent', 'queued' (offline action kept for the reconnect) or 'dropped'.
function submit(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return "sent"; }
  return enqueue(obj) ? "queued" : "dropped";   // offline → queue whitelisted actions, flushed in order on reconnect (input/resize dropped)
}
export function send(obj) { return submit(obj) === "sent"; }

export function createSession(provider, cwd, name, projectId, commandId, wake) {
  // cols/rows are the PTY's initial size; the terminal refits + resizes on focus.
  const msg = { type: "session.create", cols: 120, rows: 40, touchUi: isTouchUiEnabled() };
  if (commandId) msg.commandId = commandId; // spawn a custom command (engine resolves it; provider omitted)
  else if (provider) msg.provider = provider;   // omitted → engine default (claude-code)
  // Working dir: an explicit cwd wins; a blank cwd with NO project falls back to the configured Default working
  // directory (Settings → store.defaultCwd). If that's also blank, cwd is omitted → engine default (unchanged).
  const eff = cwd || (projectId ? "" : store.defaultCwd);
  if (eff) msg.cwd = eff;
  if (name) msg.name = name;                // optional label; omitted → unnamed
  if (projectId) msg.projectId = projectId; // spawn straight into a project (per-project + button)
  // Wake settings — only the keys the caller decided apply to this agent (wake-settings.js wakeCaps).
  if (wake && Array.isArray(wake.promptIds)) msg.promptIds = wake.promptIds.slice();
  if (wake && typeof wake.autoClear === "boolean") msg.autoClear = wake.autoClear;
  if (wake && Number.isInteger(wake.autoClearMinTokens)) msg.autoClearMinTokens = wake.autoClearMinTokens;
  msg.theme = resolvedTheme();              // 'light'|'dark' — advertise UI theme so the agent renders to match
  // Adopt+focus the session THIS local action creates — never a remote/replayed session.created. Only armed when
  // the request is on its way (sent, or queued for the reconnect); a dropped one would leave it armed for
  // whichever session arrives next.
  if (submit(msg) !== "dropped") store.expectLocalCreate();
}

export function closeSession(id) {
  // Works on live sessions and dormant (persisted) ones; the engine replies session.closed.
  send({ type: "session.close", sessionId: id });
}

export function resumeSession(id) {
  // Valid only on dormant rows; the engine re-broadcasts session.created{live:true} for the
  // same id. Silently dropped on live/unknown ids, so double-clicks are harmless. Resume
  // respawns the PTY, so re-advertise the theme too so the fresh process renders to match.
  send({ type: "session.resume", sessionId: id, touchUi: isTouchUiEnabled(), theme: resolvedTheme() });
}

export function restartSession(id, theme) {
  // Re-spawn this session's PTY (engine `session.restart` lands in parallel). Carry a light/dark theme
  // (→ COLORFGBG, so the fresh process renders themed) + the current pane size. `theme` defaults to the app
  // mode; the theme picker passes the session's chosen theme polarity so a restart applies its color mode.
  send({ type: "session.restart", sessionId: id, touchUi: isTouchUiEnabled(), theme: theme === "light" || theme === "dark" ? theme : resolvedTheme(), cols: store.termCols, rows: store.termRows });
}

// Clear this session's conversation (engine `session.clear` → requester-only session.clear.result). Resolves to
// "done", "skipped" (busy, or an unsent draft) or "failed". Never queued offline: a late clear is a surprise.
export function clearConversation(id) {
  if (!store.connected) return Promise.resolve("failed");
  return new Promise((resolve) => {
    const finish = (outcome) => { offResult(); offConnection(); resolve(outcome); };
    const offResult = store.on("session:clearResult", (ev) => { if (ev.sessionId === id) finish(ev.success ? "done" : ev.error === "busy" ? "skipped" : "failed"); });
    const offConnection = store.on("connection", (up) => { if (!up) finish("failed"); });
    send({ type: "session.clear", sessionId: id });
  });
}

// The engine applies settings together, restarting only for a changed provider or model.
export function updateSession(id, patch) { send({ type: "session.update", sessionId: id, ...patch }); }

export function renameSession(id, name) {
  // Works live AND dormant; empty string clears the name. The engine re-broadcasts
  // session.created with the new name for the same id → the store folds it in as an update.
  send({ type: "session.rename", sessionId: id, name: String(name == null ? "" : name) });
}

export function setReadAloud(id, enabled) {
  // Engine persists it + re-broadcasts session.created with the new `readAloud`, like mute.
  send({ type: "session.readAloud", sessionId: id, enabled: !!enabled });
}

export function setMute(id, muted) {
  // Engine persists it + re-broadcasts session.created with the new `muted` for the same id.
  send({ type: "session.mute", sessionId: id, muted: !!muted });
}

export function updateConfig(patch) {
  // Engine merges + broadcasts {type:'config'} to all clients. Send the full notify object,
  // not a sub-key, in case the store shallow-merges top-level keys.
  send({ type: "config.update", config: patch });
}

// Open a dropped document as a tab, BY VALUE. The browser hands us a File, so we send its bytes; the engine
// registers them exactly like a `clideck show --stdin` payload and broadcasts content.show — the same frame the
// CLI produces — so the tab draws through the existing handler, survives a refresh/restart, and closes like any
// other asset. Deliberately NOT a client-side blob: URL (dies on reload, second asset model), and deliberately
// NOT a filesystem path: recovering one means parsing text/uri-list, which only Finder is obliged to provide.
export function openContent(sessionId, doc) {
  send({ type: "content.open", sessionId, name: String(doc.name || ""), kind: String(doc.kind || ""), data: String(doc.data == null ? "" : doc.data) });
}

// Open a file the engine already has on disk, by PATH. Used by the terminal's clickable document paths, where a
// path is exactly what we have and the engine has already confirmed the file exists.
export function openContentPath(sessionId, path) { send({ type: "content.open", sessionId, path: String(path == null ? "" : path) }); }

// Drop a document the user closed. The dock removes the tab immediately either way — this is what makes the
// removal DURABLE: the engine holds shown assets in the session record and replays them on every connect, so a
// close it never hears about comes back on the next reconnect. Closing an id the engine no longer holds is a
// silent no-op there, so a stale or duplicate close is harmless.
export function closeContent(sessionId, contentId) {
  send({ type: "content.close", sessionId, contentId: String(contentId == null ? "" : contentId) });
}

// Ask which of these printed candidate strings are really renderable files. Requester-only reply
// {type:'content.resolve.result', sessionId, resolved:{candidate: absolutePath|null}}. Existence is tested
// BEFORE anything is decorated — a link that goes nowhere is worse than the plain text it replaced.
export function resolveContentPaths(sessionId, paths) { send({ type: "content.resolve", sessionId, paths }); }

export function requestConfig() { send({ type: "config.get" }); }   // engine replies {type:'config'}

export function installProvider(id, label) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return toast.error({ title: "Reconnect to install " + label });
  toast.info({ id: "install-" + id, title: "Installing " + label + "…", duration: 0 });
  send({ type: "provider.install", provider: id });
}

export function checkAvailability() { send({ type: "checkAvailability" }); }   // engine replies requester-only {type:'availability.result'}

let pluginRequestSeq = 0;
function pluginControl(type, fields = {}) {
  const requestId = "ui-" + Date.now().toString(36) + "-" + (++pluginRequestSeq).toString(36);
  send({ type, requestId, ...fields });
  return requestId;
}
export function refreshPlugins() { return pluginControl("plugins.refresh"); }
export function installPlugin(path) { return pluginControl("plugin.install", { path: String(path || "") }); }
export function removePlugin(pluginId) { return pluginControl("plugin.remove", { pluginId: String(pluginId || "") }); }
export function openPluginFolder() { return pluginControl("plugin.openFolder"); }
export function setPluginEnabled(pluginId, enabled) { return pluginControl("plugin.setEnabled", { pluginId: String(pluginId || ""), enabled: !!enabled }); }
export function updatePluginSettings(pluginId, settings) { return pluginControl("plugin.settings.update", { pluginId: String(pluginId || ""), settings: { ...(settings || {}) } }); }
export function sendPluginMessage(pluginId, event, data) { return pluginControl("plugin.message", { pluginId: String(pluginId || ""), event: String(event || ""), data }); }

// R2: answer a blocked-agent prompt (card buttons/text, or annotate marks JSON). Any client may resolve it;
// the engine broadcasts prompt.resolved to dismiss the card everywhere. `value` is an opaque string.
export function cancelPrompt(promptId) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ type: "prompt.cancel", promptId }));
  return true;
}
export function answerPrompt(promptId, value) { send({ type: "prompt.answer", promptId, value: String(value == null ? "" : value) }); }

// R2: raw file upload for a live session — PUT /upload?sessionId&name with the file as the body. Resolves to
// {ok, path, name} (name may be suffixed on collision). onProgress(fraction 0..1) fires for big files. The
// caller pastes the returned path into the terminal input (never auto-sent).
export function uploadFile(sessionId, name, body, onProgress, directory, signal) {
  const url = "/upload?sessionId=" + encodeURIComponent(sessionId) + "&name=" + encodeURIComponent(name)
    + (directory ? "&directory=" + encodeURIComponent(directory) : "");
  return xhrUpload("PUT", url, body, { onProgress, signal });
}

export function setSessionProject(id, projectId) {
  // Move a session into a project (or null = remove from project). The engine re-broadcasts the session's
  // snapshot with the new projectId → the store folds it in. On a name collision / unknown project it instead
  // re-broadcasts the UNCHANGED snapshot with an `error` (operation:'session.setProject') → setProjectRejected.
  send({ type: "session.setProject", sessionId: id, projectId: projectId || null });
}

export function deleteProject(id) {
  // Engine cascades: closes every session in the project (session.closed each), then removes it from
  // config.projects and broadcasts {type:'config'}. Irreversible — the caller confirms first.
  send({ type: "project.delete", id });
}

export function openProject(cwd) {
  // Engine opens the folder in the OS file manager; replies requester-only project.open.result
  // ({success, fallback:'copy'} on failure → the UI copies the path instead).
  send({ type: "project.open", cwd });
}

export function listDir(path, showHidden) {
  // Engine replies requester-only dirs.list.result {path(echoed), resolvedPath, entries:[{name,hidden}]}.
  send({ type: "dirs.list", path, showHidden: !!showHidden });
}
export function makeDir(parent, name) {
  // Engine replies requester-only dirs.mkdir.result {success, path} — the new folder's path on success.
  send({ type: "dirs.mkdir", parent, name });
}

export function requestTranscriptPage(sessionId, before, limit = 30, options = {}) {
  if (!store.connected) return;
  const message = { type: "transcript.page", sessionId, limit };
  if (typeof options.query === "string") message.query = options.query.slice(0, 256);
  if (typeof options.requestId === "string") message.requestId = options.requestId.slice(0, 100);
  if (Number.isSafeInteger(before) && before >= 0) message.before = before;
  send(message);
}

// Connection presentation. While the engine looks stale the engine banner already explains it, so the
// connection banner stays out of the way instead of showing a second, overlapping message.
const report = (state) => connectionStatus(stale ? 'stale' : state, reconnectWs);

export function connectWs() {
  clearTimeout(retry);
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  diagnostic?.abort();
  report(navigator.onLine === false ? "offline" : "connecting");
  try { ws = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/?protocol=${FORK_PROTOCOL}`); }
  catch { scheduleReconnect(); return; }

  const socket = ws;
  ws.onopen = () => {
    if (ws !== socket) return;
    report("connected");
    openedAt = Date.now();
    clearTimeout(healthyT);
    healthyT = setTimeout(onHealthy, HEALTHY_MS);   // survives this long → a real, working engine
    if (!stale) { initConnection(); flushQueue(); }  // fresh connect: replay + config, then flush offline actions
    else requestConfig();                            // stale probe: DON'T wipe the UI; a healthy engine replies + survives
  };
  ws.onmessage = (m) => {
    if (ws !== socket) return;
    let ev; try { ev = JSON.parse(m.data); } catch { return; }
    if (eventInterceptor && eventInterceptor(ev)) return;   // fork: side shells never reach the store
    if (ev.type === 'input.rejected') { toast.warn({title:'Input not inserted',body:ev.error}); return; }
    if (ev.type === 'input.accepted') { attachmentReceipts.get(ev.requestId)?.(ev.ok,ev.error); return; }
    if (ev.type === 'sessions.inventory') {
      if (!Array.isArray(ev.ids)) return;   // a frame we cannot reconcile against must not close every session
      const present = new Set(ev.ids);
      for (const id of store.sessions.keys()) if (!present.has(id)) store.applyEvent({ type: 'session.closed', sessionId: id });
      store.applyEvent(ev);
      resumeTerminal(ev); return;   // fork: the inventory carries the engine's transport features
    }
    if (ev.type === "input.failed") toast.error({ title: "Terminal input interrupted", body: ev.message });
    if (ev.type === "provider.install.result") {
      const label = providerOf(ev.provider).label;
      toast[ev.success ? "success" : "error"]({ id: "install-" + ev.provider,
        title: ev.success ? label + " is ready" : "Could not install " + label, body: ev.error || "" });
    }
    if (!handleTerminalFrame(ev)) store.applyEvent(ev);
  };
  ws.onclose = () => { if (ws === socket) socketClosed(true); };
  ws.onerror = () => { if (ws === socket) { try { socket.close(); } catch {} } };
}

// Everything that follows a socket ending, whether it closed itself or we dropped it. `counted` is false when we
// ended it ourselves: a deliberate reconnect says nothing about whether the engine is healthy.
function socketClosed(counted) {
  disconnectTerminalStream();
  for (const finish of [...attachmentReceipts.values()]) {
    finish(false, 'Connection closed. Delivery is uncertain. Check the terminal before sending again.');
  }
  diagnostic?.abort(); diagnostic = new AbortController();
  const controller = diagnostic;
  diagnoseConnection(controller.signal).then(status => {
    if (diagnostic === controller && !controller.signal.aborted && !store.connected) report(status);
  });
  clearTimeout(healthyT);
  store.setConnected(false);
  if (counted && openedAt) fastCloses = Date.now() - openedAt < HEALTHY_MS ? fastCloses + 1 : 0;   // count only sockets that OPENED then died fast
  openedAt = 0;
  if (fastCloses >= STALE_AFTER && !stale) { stale = true; store.setStale(true, STALE_MSG); report("stale"); }   // the failure now explains itself
  scheduleReconnect();
}

// End the current socket NOW. A half-dead connection (a phone back from the background, a network change) can
// sit in CLOSING for its whole handshake timeout, and nothing may wait for its close event: its handlers are
// detached, the cleanup runs here, and the next connection is the caller's to start.
const CLOSED = 3;   // WebSocket.CLOSED
function dropSocket() {
  const old = ws;
  if (!old) return;
  ws = null;
  old.onopen = old.onmessage = old.onclose = old.onerror = null;
  const open = old.readyState !== CLOSED;   // a socket whose close event already ran has been cleaned up
  try { old.close(); } catch {}
  if (open) socketClosed(false);
}
function initConnection() {
  transcriptRequested = false;
  diagnostic?.abort();
  store.setConnected(true);    // engine replays each live session on connect; the inventory reconciles the rest
  requestConfig();             // pull config (engine replies {type:'config'})
}
// A socket that survived HEALTHY_MS proves the engine works. If we'd gone stale, clear the banner and drop this
// probe socket so a fresh reconnect runs the normal path (full replay + inventory); otherwise just reset the counter.
function onHealthy() {
  fastCloses = 0;
  if (stale) { stale = false; store.setStale(false, ""); try { ws.close(); } catch {} }
}

function scheduleReconnect() { clearTimeout(retry); retry = setTimeout(connectWs, stale ? STALE_RETRY_MS : RETRY_MS); }

export function reconnectWs() {
  clearTimeout(retry); diagnostic?.abort();
  if (ws) { dropSocket(); }
  connectWs();
}
window.addEventListener('online', reconnectWs);
window.addEventListener('offline', () => { report('offline'); dropSocket(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') suspendTerminal();
  else if (store.connected) resumeTerminal();
  else reconnectWs();
});
store.on('filter', () => {
  if (store.search && store.connected && !transcriptRequested) {
    transcriptRequested = true; send({ type: 'transcript.cache.get' });
  }
});
