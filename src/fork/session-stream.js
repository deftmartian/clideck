'use strict';

const crypto = require('crypto');
const { splitUtf8Chunks } = require('./replay-ring');
const { normalizeTerminalSize } = require('./terminal-size');

const BATCH_MAX_BYTES = 32 * 1024;
const APPLICATION_CREDIT_BYTES = 128 * 1024;
// Transport slots: one socket can stream up to four terminals at once — `main` (the selected session, and the
// only slot an older client ever uses) plus side1..side3. Each slot has its own subscription, cursor, snapshot
// and credit; a side slot's credit is half of main's, so the worst case in flight is 320 KiB of terminal data
// (credit counts UTF-8 bytes of terminal data; JSON escaping can make the wire frames larger, and the backlog
// check below uses real wire bytes). A frame for a side slot carries `slot`; main's frames are exactly as before.
const SIDE_CREDIT_BYTES = 64 * 1024;
const MAIN_SLOT = 'main';
const SLOTS = Object.freeze([MAIN_SLOT, 'side1', 'side2', 'side3']);
const FAST_DELTA_BYTES = 64 * 1024;
const MAX_DELTA_BYTES = 256 * 1024;
const BACKLOG_HIGH_WATER = 1024 * 1024;
// Control messages (a transcript cache, a long history) can legally be MBs; one that has just been sent is
// still counted in bufferedAmount, so control traffic gets its own, much larger, overload limit.
const CONTROL_BACKLOG_LIMIT = 32 * 1024 * 1024;
const BACKLOG_RECOVERY = 256 * 1024;
const ACK_STALL_MS = 30 * 1000;
const HEARTBEAT_MS = 25 * 1000;
const RECOVERY_BUDGET_MS = 300;
const CONSUMPTION_SAFETY_FACTOR = 2;
const LARGE_SNAPSHOT_RATIO = 0.5;
const CONTROL_COMPRESSION_MIN_BYTES = 16 * 1024;

function shouldUseSnapshot(state, deltaBytes, snapshotBytes, captureMs) {
  if (state.consumptionBytesPerMs > 0) {
    // Per-frame ACK samples can overstate sustained drain rate because later
    // credit-window turns also pay scheduling and network latency. Apply a
    // conservative safety factor before using the EWMA for a larger gap.
    const deltaDrainMs = deltaBytes / state.consumptionBytesPerMs
      * CONSUMPTION_SAFETY_FACTOR;
    const snapshotDrainMs = captureMs
      + snapshotBytes / state.consumptionBytesPerMs
        * CONSUMPTION_SAFETY_FACTOR;
    return deltaDrainMs > RECOVERY_BUDGET_MS
      ? snapshotDrainMs <= deltaDrainMs * 0.75
      : deltaBytes > MAX_DELTA_BYTES
        && snapshotBytes <= deltaBytes * LARGE_SNAPSHOT_RATIO;
  }
  return deltaBytes > MAX_DELTA_BYTES
    ? snapshotBytes < deltaBytes
    : snapshotBytes <= deltaBytes * 0.75;
}

// Output is pumped directly from the replay ring in bounded frames capped at BATCH_MAX_BYTES.
function createSessionStream({ clients, getSession, snapshot, applyResize }) {
  const resizeOwners = new Map();
  let recoveryTimer = null;
  let heartbeatTimer = null;
  let nextStreamId = 1;

  function newState(slot) {
    return {
        slot,
        credit: slot === MAIN_SLOT ? APPLICATION_CREDIT_BYTES : SIDE_CREDIT_BYTES,
        sessionId: null,
        generation: null,
        sentSeq: null,
        ackedSeq: null,
        phase: 'idle',
        token: null,
        streamId: 0,
        resizeOwner: false,
        inFlight: [],
        inFlightBytes: 0,
        lastAckAt: Date.now(),
        consumptionBytesPerMs: null,
        syncTargetSeq: null,
        snapshot: null,
        missedPongs: 0,
      };
  }

  // Main lives where it always has (ws._clideckStream); side slots exist only while subscribed.
  function stateFor(ws, slot = MAIN_SLOT) {
    if (!ws._clideckStream) ws._clideckStream = newState(MAIN_SLOT);
    if (slot === MAIN_SLOT) return ws._clideckStream;
    if (!ws._clideckSlots) ws._clideckSlots = new Map();
    let state = ws._clideckSlots.get(slot);
    if (!state) { state = newState(slot); ws._clideckSlots.set(slot, state); }
    return state;
  }

  function existingSlot(ws, slot = MAIN_SLOT) {
    return slot === MAIN_SLOT ? stateFor(ws) : ws._clideckSlots?.get(slot) || null;
  }

  function slotsOf(ws) {
    return ws._clideckSlots?.size ? [stateFor(ws), ...ws._clideckSlots.values()] : [stateFor(ws)];
  }

  function slotTag(state) {
    return state.slot === MAIN_SLOT ? {} : { slot: state.slot };
  }

  function slotName(value) {
    return value === undefined || value === null ? MAIN_SLOT : String(value);
  }

  function ready(ws) {
    return ws?.readyState === 1;
  }

  function projectedBacklog(ws, raw) {
    return Number(ws.bufferedAmount || 0) + Buffer.byteLength(raw);
  }

  function terminateOverloaded(ws) {
    for (const state of slotsOf(ws)) state.phase = 'awaiting-resubscribe';
    try {
      if (typeof ws.close === 'function') ws.close(1013, 'control backlog');
      else ws.terminate?.();
    } catch {
      try { ws.terminate?.(); } catch {}
    }
  }

  function sendRaw(ws, raw, kind, state = stateFor(ws)) {
    if (!ready(ws)) return false;
    const bytes = Buffer.byteLength(raw);
    // A control message is judged by the backlog already queued against CONTROL_BACKLOG_LIMIT, never by its
    // own size. Stream frames stay bounded by the 1 MiB high-water mark.
    const overloaded = kind === 'control'
      ? Number(ws.bufferedAmount || 0) > CONTROL_BACKLOG_LIMIT
      : projectedBacklog(ws, raw) > BACKLOG_HIGH_WATER;
    if (overloaded) {
      if (kind !== 'control') {
        // The socket is shared: its backlog stalls every slot, so every subscribed slot resynchronizes.
        state.phase = 'network-backpressured';
        // A slot already waiting for its client to resubscribe has been told once; it is not told again.
        for (const other of slotsOf(ws)) {
          if (other !== state && other.sessionId && other.phase !== 'awaiting-resubscribe') other.phase = 'network-backpressured';
        }
      } else {
        terminateOverloaded(ws);
      }
      return false;
    }
    try {
      ws.send(raw, { compress: shouldCompressFrame(kind, bytes) });
      return true;
    } catch {
      return false;
    }
  }

  function sendSerialized(ws, message, kind = 'control', state) {
    return sendRaw(ws, JSON.stringify(message), kind, state);
  }

  function sendControl(ws, message) {
    return sendSerialized(ws, message, 'control');
  }

  // For a caller that has already serialized the event once for many sockets.
  function sendControlRaw(ws, raw) {
    return sendRaw(ws, raw, 'control');
  }

  function releaseResize(ws, state) {
    const id = state.sessionId;
    if (id && resizeOwners.get(id) === ws) resizeOwners.delete(id);
    state.resizeOwner = false;
  }

  function resetDelivery(state) {
    state.generation = null;
    state.sentSeq = null;
    state.ackedSeq = null;
    state.inFlight = [];
    state.inFlightBytes = 0;
    state.syncTargetSeq = null;
    state.snapshot = null;
  }

  function unsubscribe(ws, requestedId, slot) {
    const name = slotName(slot);
    const state = existingSlot(ws, name);
    if (!state) return false;
    if (requestedId && state.sessionId !== requestedId) return false;
    releaseResize(ws, state);
    state.sessionId = null;
    state.phase = 'idle';
    state.token = null;
    state.streamId = 0;
    resetDelivery(state);
    if (name !== MAIN_SLOT) ws._clideckSlots.delete(name);   // a side slot holds nothing once released
    return true;
  }

  // Resize ownership is per session; on this socket, the slot holding that session owns it.
  function claimResize(ws, id, applyOwnerSize = false) {
    const state = id ? slotsOf(ws).find(candidate => candidate.sessionId === id) : null;
    if (!state || !getSession(id)) return false;
    const previous = resizeOwners.get(id);
    if (previous && previous !== ws) {
      for (const other of slotsOf(previous)) if (other.sessionId === id) other.resizeOwner = false;
    }
    resizeOwners.set(id, ws);
    state.resizeOwner = true;
    // Typing takes ownership and the PTY takes this browser's last known size at once (applyResize ignores a
    // size the session already has, so a claim that changes nothing costs nothing).
    if (applyOwnerSize && previous !== ws && state.size) applyResize(id, state.size.cols, state.size.rows);
    return true;
  }

  function resize(ws, message) {
    const id = String(message.id || '');
    const size = normalizeTerminalSize(message.cols, message.rows);
    if (size.ok) {   // remembered for every subscriber, owner or not, so a later claim can apply it
      const holder = slotsOf(ws).find(candidate => candidate.sessionId === id);
      if (holder) holder.size = { cols: size.cols, rows: size.rows };
    }
    // A subscriber that could not measure its pane subscribes without claiming; its first real size claims the
    // session if no other client owns it. An owned session still takes sizes from its owner only.
    if (resizeOwners.get(id) !== ws && (resizeOwners.has(id) || !size.ok || !claimResize(ws, id))) return false;
    if (!size.ok) return false;
    applyResize(id, size.cols, size.rows);
    return true;
  }

  function isCurrent(state, token, id) {
    return state.token === token && state.sessionId === id && state.phase === 'planning' && ready(token.ws);
  }

  function allocateStreamId() {
    const id = nextStreamId;
    nextStreamId = nextStreamId >= 0xffffffff ? 1 : nextStreamId + 1;
    return id;
  }

  function commitSubscription(ws, id, slot, { claim, cols, rows }) {
    const state = stateFor(ws, slot);
    // A resubscribe of the same session (resync, reconnect of one slot) keeps the PTY size ownership.
    if (!(state.sessionId === id && state.resizeOwner && resizeOwners.get(id) === ws)) releaseResize(ws, state);
    // Only a measured pane (it claims on subscribe) records a size; an unmeasured subscriber sends the client
    // fallback 80x24, which typing must never apply. The same session keeps what its pane last reported.
    state.size = claim ? { cols, rows } : (state.sessionId === id ? state.size : null) || null;
    state.sessionId = id;
    state.phase = 'planning';
    state.token = { ws, value: crypto.randomUUID() };
    state.streamId = allocateStreamId();
    state.lastAckAt = Date.now();
    resetDelivery(state);
    if (claim) {
      claimResize(ws, id);
      applyResize(id, cols, rows);
    }
    return { state, token: state.token };
  }

  function noteInFlight(state, frame) {
    state.inFlight.push(frame);
    state.inFlightBytes += frame.bytes;
  }

  function availableCredit(state) {
    return Math.max(0, state.credit - state.inFlightBytes);
  }

  function requestResubscribe(ws, state, id, reason) {
    if (state.phase === 'awaiting-resubscribe') return false;
    state.phase = 'awaiting-resubscribe';
    sendControl(ws, { type: 'session.resyncRequired', id, reason, ...slotTag(state) });
    return false;
  }

  function announceSync(ws, state, session, id, mode, targetSeq, detail = {}) {
    state.syncTargetSeq = targetSeq;
    return sendControl(ws, {
      type: 'session.sync',
      id,
      streamId: state.streamId,
      generation: session.outputGeneration,
      mode,
      targetSeq,
      ...detail,
      ...slotTag(state),
    });
  }

  function sendRangeFrame(ws, state, id, segment, replay) {
    if (segment.bytes > availableCredit(state)) return false;
    const kind = replay ? 'replay' : 'live';
    const accepted = sendSerialized(ws, {
      type: 'output',
      id,
      streamId: state.streamId,
      data: segment.data,
      replay,
      generation: state.generation,
      startSeq: segment.startSeq,
      endSeq: segment.endSeq,
      ...slotTag(state),
    }, kind, state);
    if (!accepted) return false;
    noteInFlight(state, {
      kind: 'range',
      bytes: segment.bytes,
      startSeq: segment.startSeq,
      endSeq: segment.endSeq,
      sentAt: Date.now(),
    });
    state.sentSeq = segment.endSeq;
    return true;
  }

  function pumpRange(ws, state, session, endSeq = session.outputSeq, replay = false) {
    if (!ready(ws) || state.phase !== 'streaming') return false;
    if (!Number.isSafeInteger(state.sentSeq) || state.sentSeq >= endSeq) return true;
    if (!session.replayRing.contains(state.sentSeq, endSeq)) {
      return requestResubscribe(ws, state, state.sessionId, 'buffer-gap');
    }
    while (state.sentSeq < endSeq) {
      const credit = availableCredit(state);
      if (credit < 1) return true;
      const maxBytes = Math.min(BATCH_MAX_BYTES, credit);
      const rangeEnd = Number.isSafeInteger(state.syncTargetSeq)
        && state.sentSeq < state.syncTargetSeq
        ? Math.min(endSeq, state.syncTargetSeq)
        : endSeq;
      const iterator = session.replayRing.segments(state.sentSeq, rangeEnd, maxBytes);
      const next = iterator.next();
      if (next.done) break;
      const isReplay = replay || state.sentSeq < state.syncTargetSeq;
      if (!sendRangeFrame(ws, state, state.sessionId, next.value, isReplay)) return false;
    }
    return true;
  }

  function pumpSnapshot(ws, state) {
    const pending = state.snapshot;
    if (!pending || state.phase !== 'snapshotting') return false;
    while (pending.nextPart < pending.parts.length) {
      const chunk = pending.parts[pending.nextPart];
      if (chunk.bytes > availableCredit(state)) return true;
      const part = pending.nextPart;
      const accepted = sendSerialized(ws, {
        type: 'session.snapshot',
        id: state.sessionId,
        streamId: state.streamId,
        generation: state.generation,
        atSeq: pending.atSeq,
        cols: pending.cols,
        rows: pending.rows,
        data: chunk.data,
        part,
        parts: pending.parts.length,
        ...slotTag(state),
      }, 'snapshot', state);
      if (!accepted) return false;
      noteInFlight(state, {
        kind: 'snapshot',
        bytes: chunk.bytes,
        part,
        sentAt: Date.now(),
      });
      pending.nextPart += 1;
    }
    return true;
  }

  function beginCurrent(ws, state, session, id, targetSeq) {
    state.generation = session.outputGeneration;
    state.sentSeq = targetSeq;
    state.ackedSeq = targetSeq;
    state.phase = 'streaming';
    announceSync(ws, state, session, id, 'current', targetSeq, { deltaBytes: 0 });
    return true;
  }

  function beginDelta(ws, state, session, id, cursorSeq, targetSeq, deltaBytes) {
    state.generation = session.outputGeneration;
    state.sentSeq = cursorSeq;
    state.ackedSeq = cursorSeq;
    state.phase = 'streaming';
    announceSync(ws, state, session, id, 'delta', targetSeq, { deltaBytes });
    return pumpRange(ws, state, session, session.outputSeq, false);
  }

  function beginSnapshot(ws, state, session, id, captured, reason, snapshotBytes, deltaBytes = null) {
    const parts = splitUtf8Chunks(captured.data, BATCH_MAX_BYTES);
    if (!parts.length) parts.push({ data: '', bytes: 0 });
    state.generation = session.outputGeneration;
    state.sentSeq = captured.atSeq;
    state.ackedSeq = null;
    state.phase = 'snapshotting';
    state.snapshot = {
      parts,
      nextPart: 0,
      ackedPart: -1,
      atSeq: captured.atSeq,
      cols: captured.cols,
      rows: captured.rows,
    };
    announceSync(ws, state, session, id, 'snapshot', captured.atSeq, {
      reason,
      snapshotBytes,
      cols: captured.cols,
      rows: captured.rows,
      ...(Number.isFinite(deltaBytes) ? { deltaBytes } : {}),
    });
    return pumpSnapshot(ws, state);
  }

  async function captureSnapshot(ws, state, token, id, atSeq, reason, deltaBytes = null) {
    const started = Date.now();
    let captured;
    try {
      captured = await snapshot(id, atSeq);
    } catch (error) {
      // ServerCapture.snapshot() bounds its own size (it ends in a trimmed plain-text viewport), so only a
      // disposed or failed capture lands here.
      if (!isCurrent(state, token, id)) return null;
      requestResubscribe(ws, state, id, error.message || 'snapshot-failed');
      return null;
    }
    const captureMs = Math.max(0, Date.now() - started);
    if (!isCurrent(state, token, id)) return null;
    const session = getSession(id);
    if (!session || captured.atSeq < atSeq || captured.atSeq > session.outputSeq) {
      requestResubscribe(ws, state, id, 'snapshot-sequence-mismatch');
      return null;
    }
    const snapshotBytes = Buffer.byteLength(captured.data || '');
    return { captured, session, reason, snapshotBytes, deltaBytes, captureMs };
  }

  async function subscribe(ws, message) {
    const id = String(message.id || '');
    const slot = slotName(message.slot);
    const tag = slot === MAIN_SLOT ? {} : { slot };
    if (!SLOTS.includes(slot)) {
      sendControl(ws, { type: 'session.resyncRequired', id, reason: 'invalid-slot', slot });
      return false;
    }
    const session = getSession(id);
    const size = normalizeTerminalSize(message.cols, message.rows);
    if (!size.ok) {
      sendControl(ws, { type: 'session.resyncRequired', id, reason: 'invalid-size', ...tag });
      return false;
    }
    if (!session) {
      sendControl(ws, { type: 'session.resyncRequired', id, reason: 'session-missing', ...tag });
      return false;
    }
    // One session, one slot per socket. A side slot cannot take a session another slot holds; main (the
    // selected session) always wins and releases a side slot that held it.
    const holder = slotsOf(ws).find(candidate => candidate.slot !== slot && candidate.sessionId === id);
    if (holder) {
      if (slot !== MAIN_SLOT) {
        sendControl(ws, { type: 'session.resyncRequired', id, reason: 'slot-conflict', slot });
        return false;
      }
      unsubscribe(ws, id, holder.slot);
      sendControl(ws, { type: 'session.resyncRequired', id, reason: 'slot-conflict', slot: holder.slot });
    }

    const { state, token } = commitSubscription(ws, id, slot, {
      claim: !!message.claimResize,
      cols: size.cols,
      rows: size.rows,
    });
    session.outputGeneration = session.outputGeneration || crypto.randomUUID();
    const targetSeq = session.outputSeq;
    const cursor = message.cursor;
    const wantsAuto = message.strategy === 'auto';
    const validCursor = wantsAuto
      && cursor
      && cursor.generation === session.outputGeneration
      && Number.isSafeInteger(cursor.seq)
      && session.replayRing.contains(cursor.seq, targetSeq);

    if (!validCursor) {
      const reason = wantsAuto
        ? (cursor?.generation !== session.outputGeneration ? 'generation-changed' : 'buffer-gap')
        : undefined;
      const result = await captureSnapshot(ws, state, token, id, targetSeq, reason);
      if (!result) return false;
      return beginSnapshot(
        ws, state, result.session, id, result.captured,
        result.reason, result.snapshotBytes,
      );
    }
    if (cursor.seq === targetSeq) return beginCurrent(ws, state, session, id, targetSeq);

    const deltaBytes = session.replayRing.byteLengthBetween(cursor.seq, targetSeq);
    if (deltaBytes <= FAST_DELTA_BYTES) {
      return beginDelta(ws, state, session, id, cursor.seq, targetSeq, deltaBytes);
    }

    const result = await captureSnapshot(
      ws, state, token, id, targetSeq,
      deltaBytes > MAX_DELTA_BYTES ? 'large-delta' : 'snapshot-cheaper',
      deltaBytes,
    );
    if (!result) return false;
    if (shouldUseSnapshot(state, deltaBytes, result.snapshotBytes, result.captureMs)) {
      return beginSnapshot(
        ws, state, result.session, id, result.captured,
        result.reason, result.snapshotBytes, deltaBytes,
      );
    }
    if (!result.session.replayRing.contains(cursor.seq, targetSeq)) {
      return beginSnapshot(
        ws, state, result.session, id, result.captured,
        'buffer-gap', result.snapshotBytes, deltaBytes,
      );
    }
    return beginDelta(ws, state, result.session, id, cursor.seq, targetSeq, deltaBytes);
  }

  function freeCredit(state, match) {
    let bytes = 0;
    let oldest = null;
    const retained = [];
    for (const frame of state.inFlight) {
      if (match(frame)) {
        bytes += frame.bytes;
        oldest = oldest === null ? frame.sentAt : Math.min(oldest, frame.sentAt);
      } else {
        retained.push(frame);
      }
    }
    state.inFlight = retained;
    state.inFlightBytes = Math.max(0, state.inFlightBytes - bytes);
    return { bytes, oldest };
  }

  function noteConsumption(state, bytes, oldest) {
    state.lastAckAt = Date.now();
    if (!bytes || oldest === null) return;
    const elapsed = Math.max(1, state.lastAckAt - oldest);
    const rate = bytes / elapsed;
    state.consumptionBytesPerMs = state.consumptionBytesPerMs === null
      ? rate
      : state.consumptionBytesPerMs * 0.8 + rate * 0.2;
  }

  function acknowledge(ws, message) {
    const state = existingSlot(ws, slotName(message.slot));
    if (!state) return false;
    if (Number(message.streamId) !== state.streamId
      || String(message.id || '') !== state.sessionId
      || String(message.generation || '') !== state.generation) {
      return false;
    }
    const session = getSession(state.sessionId);
    if (!session) return false;

    if (state.phase === 'snapshotting') {
      const part = Number(message.part);
      const pending = state.snapshot;
      if (!pending || !Number.isSafeInteger(part)
        || part < pending.ackedPart || part >= pending.nextPart) {
        return false;
      }
      pending.ackedPart = part;
      const released = freeCredit(state, frame => frame.kind === 'snapshot' && frame.part <= part);
      noteConsumption(state, released.bytes, released.oldest);
      if (part === pending.parts.length - 1) {
        state.ackedSeq = pending.atSeq;
        state.snapshot = null;
        state.phase = 'streaming';
        return pumpRange(ws, state, session, session.outputSeq, false);
      }
      return pumpSnapshot(ws, state);
    }

    if (state.phase !== 'streaming') return false;
    const seq = Number(message.seq);
    if (!Number.isSafeInteger(seq) || seq < state.ackedSeq || seq > state.sentSeq) {
      if (Number.isSafeInteger(seq) && seq > state.sentSeq) {
        requestResubscribe(ws, state, state.sessionId, 'invalid-ack');
      }
      return false;
    }
    if (seq === state.ackedSeq) return true;
    if (!state.inFlight.some(frame => frame.kind === 'range' && frame.endSeq === seq)) {
      return false;
    }
    const released = freeCredit(state, frame => frame.kind === 'range' && frame.endSeq <= seq);
    state.ackedSeq = seq;
    noteConsumption(state, released.bytes, released.oldest);
    return pumpRange(ws, state, session, session.outputSeq, false);
  }

  function deliverOutput(id) {
    const session = getSession(id);
    if (!session) return;
    for (const ws of clients) {
      for (const state of slotsOf(ws)) {
        if (state.sessionId !== id || state.phase !== 'streaming') continue;
        if (state.generation !== session.outputGeneration || !Number.isSafeInteger(state.sentSeq)) {
          requestResubscribe(ws, state, id, 'generation-changed');
          continue;
        }
        pumpRange(ws, state, session, session.outputSeq, false);
      }
    }
  }

  function clearSession(id) {
    resizeOwners.delete(id);
    for (const ws of clients) {
      for (const state of slotsOf(ws)) if (state.sessionId === id) unsubscribe(ws, id, state.slot);
    }
  }

  function register(ws) {
    clients.add(ws);
    const state = stateFor(ws);
    state.missedPongs = 0;
    ws.on('pong', () => { state.missedPongs = 0; });
  }

  function unregister(ws) {
    for (const state of slotsOf(ws)) unsubscribe(ws, undefined, state.slot);
    clients.delete(ws);
    delete ws._clideckStream;
    delete ws._clideckSlots;
  }

  function start() {
    if (!recoveryTimer) {
      recoveryTimer = setInterval(() => {
        const now = Date.now();
        for (const ws of clients) {
          for (const state of slotsOf(ws)) {
            if (state.phase === 'network-backpressured'
              && ready(ws)
              && Number(ws.bufferedAmount || 0) <= BACKLOG_RECOVERY) {
              requestResubscribe(ws, state, state.sessionId, 'backpressure');
              continue;
            }
            if ((state.phase === 'streaming' || state.phase === 'snapshotting')
              && state.inFlight.length > 0
              && now - Math.max(state.lastAckAt, state.inFlight[0].sentAt) >= ACK_STALL_MS) {
              requestResubscribe(ws, state, state.sessionId, 'ack-stall');
            }
          }
        }
      }, 100);
      recoveryTimer.unref?.();
    }
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        for (const ws of clients) {
          const state = stateFor(ws);
          if (!ready(ws)) continue;
          if (state.missedPongs >= 2) {
            try { ws.terminate(); } catch {}
            continue;
          }
          state.missedPongs += 1;
          try { ws.ping(); } catch {}
        }
      }, HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    }
  }

  function stop() {
    clearInterval(recoveryTimer);
    clearInterval(heartbeatTimer);
    recoveryTimer = null;
    heartbeatTimer = null;
  }

  return {
    acknowledge,
    clearSession,
    deliverOutput,
    claimResize,
    register,
    resize,
    sendControl,
    sendControlRaw,
    start,
    stop,
    subscribe,
    unsubscribe,
    unregister,
    _stateFor: stateFor,
    _slotState: existingSlot,
    _slotsOf: slotsOf,
    _resizeOwner: id => resizeOwners.get(id),
  };
}

function shouldCompressFrame(kind, bytes) {
  return kind === 'replay'
    || kind === 'snapshot'
    || (kind === 'control' && bytes >= CONTROL_COMPRESSION_MIN_BYTES);
}

module.exports = {
  ACK_STALL_MS,
  APPLICATION_CREDIT_BYTES,
  BACKLOG_HIGH_WATER,
  BACKLOG_RECOVERY,
  BATCH_MAX_BYTES,
  CONTROL_BACKLOG_LIMIT,
  CONTROL_COMPRESSION_MIN_BYTES,
  FAST_DELTA_BYTES,
  HEARTBEAT_MS,
  MAX_DELTA_BYTES,
  RECOVERY_BUDGET_MS,
  SIDE_CREDIT_BYTES,
  SLOTS,
  createSessionStream,
  shouldCompressFrame,
};
