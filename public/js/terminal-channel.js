// Shared terminal stream-channel state machine used by both the main terminal
// (terminal-stream.js) and transport side slots (terminal-slots.js).
import { clampCols, clampRows } from "./terminal-shared.js";

export const PROBE_MS = 2000;

export function createTerminalChannel(options) {
  const {
    slot = null,
    getSessionId,
    isActive,
    send,
    fit,
    size,
    claimResize = (measured) => measured,
    onUnmeasured,
    onSubscribed,
    resetOutput,
    write,
    onResyncRequired,
    requestResubscribe,
    onProbeExhausted,
  } = options;

  let cursor = null;       // { id, generation, seq, complete }
  let streamId = null;
  let pending = false;
  let probe = 0;
  let probeRetried = false;
  let epoch = 0;
  let snapshotPart = 0;
  let receivedSeq = 0;
  let pendingWrites = 0;

  const sendFrame = (frame) => send(slot ? { ...frame, slot } : frame);
  const resyncSnapshot = () => (requestResubscribe ? requestResubscribe({ snapshot: true }) : subscribe({ snapshot: true }));

  function invalidatePending() {
    if (pendingWrites > 0 && cursor) cursor.complete = false;
    pendingWrites = 0;
  }

  function subscribe({ snapshot = false, _retry = false } = {}) {
    if (!isActive()) return false;
    const id = getSessionId();
    if (!id) return false;
    // Unparsed bytes still in xterm's queue are not a usable resume cursor.
    invalidatePending();
    if (!_retry) probeRetried = false;
    const measured = fit ? fit() !== false : true;
    if (!measured) { try { onUnmeasured?.(); } catch {} }
    const dims = (size && size()) || {};
    const cols = clampCols(dims.cols, 80);
    const rows = clampRows(dims.rows, 24);
    const valid = !snapshot && cursor && cursor.id === id && cursor.complete ? cursor : null;
    pending = true;
    epoch++;
    sendFrame({
      type: "session.subscribe",
      id,
      claimResize: !!claimResize(measured),
      strategy: snapshot ? "snapshot" : "auto",
      cols,
      rows,
      ...(valid && { cursor: { generation: valid.generation, seq: valid.seq } }),
    });
    try { onSubscribed?.(cols, rows, measured); } catch {}
    clearTimeout(probe);
    probe = setTimeout(() => {
      if (!pending || !isActive()) return;
      if (!probeRetried) {
        probeRetried = true;
        subscribe({ snapshot: true, _retry: true });
        return;
      }
      if (onProbeExhausted) {
        pending = false;
        probeRetried = false;
        onProbeExhausted();
      } else {
        subscribe({ snapshot: true, _retry: true });
      }
    }, PROBE_MS);
    return true;
  }

  function suspend({ sendUnsubscribe = true } = {}) {
    clearTimeout(probe);
    probe = 0;
    pending = false;
    probeRetried = false;
    invalidatePending();
    epoch++;
    if (sendUnsubscribe) {
      const id = getSessionId() || cursor?.id;
      if (id) sendFrame({ type: "session.unsubscribe", id });
    }
  }

  function disconnect() {
    clearTimeout(probe);
    probe = 0;
    pending = false;
    probeRetried = false;
    streamId = null;
    invalidatePending();
    epoch++;
  }

  function reset() {
    clearTimeout(probe);
    probe = 0;
    cursor = null;
    streamId = null;
    pending = false;
    probeRetried = false;
    snapshotPart = 0;
    receivedSeq = 0;
    pendingWrites = 0;
    epoch++;
  }

  function release() {
    clearTimeout(probe);
    probe = 0;
    pending = false;
    probeRetried = false;
    pendingWrites = 0;
    epoch++;
  }

  function handle(event) {
    const id = getSessionId();
    if (!id || event.id !== id) return true;
    if (event.type === "session.resyncRequired") {
      if (onResyncRequired && onResyncRequired(event) === true) return true;
      resyncSnapshot();
      return true;
    }
    if (event.type === "session.sync") {
      clearTimeout(probe);
      probe = 0;
      pending = false;
      probeRetried = false;
      invalidatePending();
      epoch++;
      streamId = event.streamId;
      if (event.mode === "snapshot") {
        try { resetOutput?.(); } catch {}
        snapshotPart = 0;
        cursor = { id: event.id, generation: event.generation, seq: event.targetSeq, complete: false };
      } else if (event.mode === "current") {
        cursor = { id: event.id, generation: event.generation, seq: event.targetSeq, complete: true };
      } else if (!cursor || cursor.id !== event.id || cursor.generation !== event.generation) {
        resyncSnapshot();
        return true;
      }
      receivedSeq = cursor ? cursor.seq : 0;
      return true;
    }
    if (event.type === "session.subscribed") return true;
    if (event.type !== "output" && event.type !== "session.snapshot") return false;
    if (pending || event.streamId !== streamId || !cursor || event.generation !== cursor.generation) return true;
    const isSnapshot = event.type === "session.snapshot";
    if ((isSnapshot && event.part !== snapshotPart) || (!isSnapshot && event.startSeq !== receivedSeq)) {
      resyncSnapshot();
      return true;
    }
    if (isSnapshot) snapshotPart++;
    // Track received sequence separately while xterm drains queued writes. ACKs
    // advance only in the parser callback, never when the WebSocket delivers bytes.
    const parsedSeq = isSnapshot ? event.atSeq : event.endSeq;
    receivedSeq = parsedSeq;
    const activeEpoch = epoch;
    pendingWrites++;
    let done = false;
    const parsed = () => {
      if (done) return;
      done = true;
      if (epoch !== activeEpoch || !isActive() || getSessionId() !== event.id) return;
      pendingWrites = Math.max(0, pendingWrites - 1);
      if (!cursor) return;
      cursor.seq = parsedSeq;
      if (!isSnapshot || event.part === event.parts - 1) cursor.complete = true;
      sendFrame({
        type: "session.ack",
        id: event.id,
        streamId: event.streamId,
        generation: event.generation,
        ...(isSnapshot ? { part: event.part } : { seq: event.endSeq }),
      });
    };
    write(event, isSnapshot || event.replay === true, parsed);
    return true;
  }

  return {
    subscribe,
    suspend,
    disconnect,
    reset,
    release,
    handle,
    get cursor() { return cursor ? { ...cursor } : null; },
    get pendingWrites() { return pendingWrites; },
  };
}
