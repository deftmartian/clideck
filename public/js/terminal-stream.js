import { createTerminalChannel } from './terminal-channel.js';
import { configureSlots, handleSlotFrame, noteInventory, resumeSlots, resetSlots, disconnectSlots, slotsSupported } from './terminal-slots.js';

const SLOT_FRAMES = new Set(['session.sync', 'session.subscribed', 'session.snapshot', 'output', 'session.resyncRequired']);
let client;
let historyRequest;
let subscribeSeq = 0;
let pendingSnapshot = false;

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
  write: (event, isReplay, parsed) => {
    if (typeof client?.write === 'function') {
      client.write(event.id, event.data, isReplay, parsed);
    } else {
      client.store.applyEvent({ type: 'output', sessionId: event.id, data: event.data, replay: isReplay, parsed });
    }
  },
  requestResubscribe: (opts) => subscribeTerminal(opts),
  onProbeExhausted: () => client?.reconnect?.(),
});

export function configureTerminalStream(config) { client = config; configureSlots(config); }

export function resetTerminalOutput() {
  // RIS must follow queued writes; synchronous reset lets older bytes paint over a new snapshot.
  client?.term.write('\x1bc');
}

export function subscribeTerminal(options = {}) {
  if (!client) return;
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
  if (session.live === false) {
    suspendTerminal();
    historyRequest = crypto.randomUUID();
    client.send({ type: 'session.history.get', sessionId: session.id, requestId: historyRequest });
    return;
  }
  mainChannel.subscribe({ snapshot });
}

export function suspendTerminal() {
  subscribeSeq++;
  pendingSnapshot = false;
  mainChannel.suspend({ sendUnsubscribe: !!client });
}

export function resetTerminalStream() {
  subscribeSeq++;
  pendingSnapshot = false;
  mainChannel.reset();
  resetSlots();
}

export function handleTerminalFrame(event) {
  if (!client) return false;
  // Side slots route by slot before anything else (their sessions are never the selected one).
  if (event.slot !== undefined && event.slot !== 'main' && SLOT_FRAMES.has(event.type)) return handleSlotFrame(event);
  if (event.type === 'session.history') {
    if (event.id === client.store.activeId && event.requestId === historyRequest && client.store.active()?.live === false) {
      resetTerminalOutput(); client.store.active().outputBuf = '';
      client.store.applyEvent({ type: 'output', sessionId: event.id, data: event.data, replay: true });
    }
    return true;
  }
  if (!SLOT_FRAMES.has(event.type)) return false;
  // Unsequenced dormant history still follows upstream's read-only replay path.
  if (event.type === 'output' && event.streamId === undefined) return false;
  if (event.id !== client.store.activeId || hidden()) return true;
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
  mainChannel.disconnect();
  disconnectSlots();
}
