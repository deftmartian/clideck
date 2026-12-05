import { createTerminalChannel, PERMANENT_REFUSALS } from './terminal-channel.js';
import { configureSlots, handleSlotFrame, noteInventory, resumeSlots, disconnectSlots, slotsSupported } from './terminal-slots.js';

const SLOT_FRAMES = new Set(['session.sync', 'session.subscribed', 'session.snapshot', 'output', 'session.resyncRequired']);
let client;
let historyRequest;
let subscribeSeq = 0;
let pendingSnapshot = false;
let refusedId = null;        // session the engine refused for a reason that will not change; retried on its next update
let resyncStreak = 0;        // consecutive resubscribe requests without a completed sync
let resyncTimer = 0;
let historyShown = null;     // which dormant session's history the terminal holds right now (and its retention)
const RESYNC_BACKOFF_MS = 250, RESYNC_MAX_MS = 8000;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

const mainChannel = createTerminalChannel({
  slot: null,
  getSessionId: () => client?.store.activeId || null,
  isActive: () => !!(client && client.store.connected && !hidden()),
  send: (frame) => client?.send(frame),
  fit: () => (client?.fit ? client.fit() !== false : true),
  size: () => ({ cols: client?.term.cols, rows: client?.term.rows }),
  claimResize: (measured) => measured || !slotsSupported(),
  resetOutput: () => {
    resetTerminalOutput();
    const session = client?.store.active();
    if (session) session.outputBuf = '';
  },
  write: (event, isReplay, parsed) => client.write(event.id, event.data, isReplay, parsed),
  onResyncRequired: (event) => {
    if (!PERMANENT_REFUSALS.has(event.reason)) return false;
    // Asking again gets the same answer. Stop, and try again when the session next changes.
    refusedId = event.id;
    mainChannel.suspend({ sendUnsubscribe: false });
    return true;
  },
  // Each request that no completed sync has answered waits longer than the last, so a refusal that is not
  // on the permanent list cannot spin the socket.
  requestResubscribe: (opts) => {
    clearTimeout(resyncTimer);
    const wait = resyncStreak === 0 ? 0 : Math.min(RESYNC_BACKOFF_MS * 2 ** (resyncStreak - 1), RESYNC_MAX_MS);
    resyncStreak++;
    if (wait === 0) subscribeTerminal({ ...opts, retry: true });
    else resyncTimer = setTimeout(() => subscribeTerminal({ ...opts, retry: true }), wait);
  },
  onProbeExhausted: () => client?.reconnect?.(),
});

export function configureTerminalStream(config) {
  client = config;
  configureSlots(config);
  config.store.on?.('session:update', (id) => {
    if (id !== refusedId) return;
    refusedId = null;
    subscribeTerminal();
  });
}

export function resetTerminalOutput() {
  historyShown = null;
  // RIS must follow queued writes; synchronous reset lets older bytes paint over a new snapshot.
  client?.term.write('\x1bc');
}

export function subscribeTerminal(options = {}) {
  if (!client) return;
  // A subscribe from anywhere but the backoff itself (a session switch, a refocus) supersedes a pending retry,
  // which would otherwise reset the terminal of whichever session is selected by then.
  if (!options.retry) { clearTimeout(resyncTimer); resyncStreak = 0; }
  if (options.snapshot) pendingSnapshot = true;
  const seq = ++subscribeSeq;
  client.term.write('', () => {
    if (seq !== subscribeSeq) return;
    const snapshot = pendingSnapshot;
    pendingSnapshot = false;
    beginSubscription({ snapshot });
  });
}

function beginSubscription({ snapshot = false } = {}) {
  if (!client || !client.store.connected || hidden()) return;
  const session = client.store.active();
  if (!session) return;
  if (session.id !== refusedId) refusedId = null;
  if (session.live === false) {
    // The terminal already shows this history (the page was only hidden, or the socket dropped): refetching
    // would reset it and lose the scroll position and selection.
    if (historyShown === historyKey(session)) return;
    suspendTerminal();
    historyRequest = crypto.randomUUID();
    client.send({ type: 'session.history.get', sessionId: session.id, requestId: historyRequest });
    return;
  }
  mainChannel.subscribe({ snapshot });
}

const historyKey = (session) => session.id + '|' + JSON.stringify(session.historyRetention || null);

export function suspendTerminal() {
  subscribeSeq++;
  pendingSnapshot = false;
  clearTimeout(resyncTimer);
  mainChannel.suspend({ sendUnsubscribe: !!client });
}

export function handleTerminalFrame(event) {
  if (!client) return false;
  // Side slots route by slot before anything else (their sessions are never the selected one).
  if (event.slot !== undefined && event.slot !== 'main' && SLOT_FRAMES.has(event.type)) return handleSlotFrame(event);
  if (event.type === 'session.history') {
    if (event.id === client.store.activeId && event.requestId === historyRequest && client.store.active()?.live === false) {
      resetTerminalOutput(); client.store.active().outputBuf = '';
      client.store.applyEvent({ type: 'output', sessionId: event.id, data: event.data, replay: true });
      historyShown = historyKey(client.store.active());
    }
    return true;
  }
  if (!SLOT_FRAMES.has(event.type)) return false;
  // Unsequenced dormant history still follows upstream's read-only replay path.
  if (event.type === 'output' && event.streamId === undefined) return false;
  if (event.id !== client.store.activeId || hidden()) return true;
  if (event.type === 'session.sync') { resyncStreak = 0; clearTimeout(resyncTimer); }   // a retry still waiting would reset the terminal again
  return mainChannel.handle(event);
}

// `inventory` is the engine's sessions.inventory when the resume comes from (re)connecting; it carries the
// engine's capabilities, which decide whether side slots may be used at all.
export function resumeTerminal(inventory) {
  if (inventory) noteInventory(inventory);   // first: whether the engine has slots decides how the subscribe claims
  subscribeTerminal();
  if (inventory) resumeSlots();              // side slots follow page visibility themselves
}

export function disconnectTerminalStream() {
  subscribeSeq++;
  pendingSnapshot = false;
  clearTimeout(resyncTimer);
  mainChannel.disconnect();
  disconnectSlots();
}
