// Side terminal streams (fork, transport slots). The selected session streams through terminal-stream.js on the
// socket's `main` slot. Up to three more terminals (step 4's side shells) stream at the same time through the side
// slots side1..side3: each has its own subscription, cursor, snapshot and acknowledgements, and every frame for
// it carries `slot`, so output for one slot can never land in another.
//
// Slots are used only when the engine advertised "slots" in sessions.inventory. An older engine ignores `slot`
// and would treat a side subscribe as the main one, replacing the selected terminal's stream; so without the
// capability, subscribe() refuses.
//
// No UI here. A caller supplies a sink for its own terminal:
//   write(data, replay, parsed)      — parse the bytes, then call parsed()
//   reset()                          — clear before a snapshot (optional)
//   fit()                            — measure the pane; false when it cannot be measured (hidden, not laid out)
//   size()                           — { cols, rows } after fit
//   forgetSize()                     — drop the size it last sent the engine (called when fit() returned false)
//   onSubscribed(cols, rows, meas)   — called after session.subscribe is actually sent (optional)
//   closed(reason)                   — the engine refused or dropped the slot (optional)
import { createTerminalChannel } from "./terminal-channel.js";

export const SIDE_SLOTS = Object.freeze(["side1", "side2", "side3"]);
const PERMANENT = new Set(["invalid-slot", "slot-conflict", "session-missing"]);

let config = null, supported = false;
const slots = new Map();               // slot -> instance
const readyListeners = new Set();

export function configureSlots(options) {
  config = options;
  if (typeof document !== "undefined" && document.addEventListener && !configureSlots.watching) {
    configureSlots.watching = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") suspendSlots();
      else resumeSlots();
    });
  }
}
const connected = () => !!(config && config.store && config.store.connected);
const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export function slotsSupported() { return supported; }
export function onSlotsReady(fn) {
  if (typeof fn !== "function") return () => {};
  readyListeners.add(fn);
  if (supported) { try { fn(); } catch {} }
  return () => readyListeners.delete(fn);
}
export function noteInventory(inventory) {
  const was = supported;
  supported = !!(inventory && Array.isArray(inventory.features) && inventory.features.includes("slots"));
  if (!supported) for (const instance of [...slots.values()]) instance.drop("unsupported");
  else if (!was) for (const fn of [...readyListeners]) { try { fn(); } catch {} }
}

// Stream `sessionId` into `sink` on side slot `slot`. Returns a handle, or null when slots are unsupported, the
// slot is taken or unknown, or this browser already streams that session in another side slot.
export function subscribe(sessionId, slot, sink) {
  const id = String(sessionId || "");
  if (!supported || !config || !id || !SIDE_SLOTS.includes(slot) || slots.has(slot) || !sink || typeof sink.write !== "function") return null;
  if ([...slots.values()].some((instance) => instance.sessionId === id)) return null;
  const instance = createInstance(id, slot, sink);
  slots.set(slot, instance);
  instance.subscribe();
  return {
    slot, sessionId: id,
    unsubscribe: () => instance.close(),
    resubscribe: () => instance.subscribe({ snapshot: true }),
    get cursor() { return instance.cursor; },
  };
}

function createInstance(sessionId, slot, sink) {
  const instance = { sessionId, slot };
  const channel = createTerminalChannel({
    slot,
    getSessionId: () => sessionId,
    isActive: () => slots.get(slot) === instance && connected() && !hidden(),
    send: (message) => config.send(message),
    fit: () => (sink.fit ? sink.fit() !== false : true),
    size: () => (sink.size && sink.size()) || {},
    claimResize: (measured) => measured,
    onUnmeasured: () => sink.forgetSize?.(),
    onSubscribed: (cols, rows, measured) => sink.onSubscribed?.(cols, rows, measured),
    resetOutput: () => sink.reset?.(),
    write: (event, isReplay, parsed) => sink.write(event.data, isReplay, parsed),
    onResyncRequired: (event) => {
      if (PERMANENT.has(event.reason)) { instance.drop(event.reason); return true; }
      return false;
    },
  });
  instance.subscribe = (opts) => channel.subscribe(opts);
  instance.suspend = () => channel.suspend({ sendUnsubscribe: connected() });
  instance.disconnect = () => channel.disconnect();
  instance.reset = () => channel.reset();
  instance.release = () => { channel.release(); if (slots.get(slot) === instance) slots.delete(slot); };
  instance.close = () => { if (slots.get(slot) !== instance) return; instance.suspend(); instance.release(); };
  instance.drop = (reason) => { if (slots.get(slot) !== instance) return; instance.release(); try { sink.closed?.(reason); } catch {} };
  instance.handle = (event) => channel.handle(event);
  Object.defineProperty(instance, "cursor", { get: () => channel.cursor });
  return instance;
}

// Every frame that names a side slot is consumed here, whether or not this browser still streams it.
export function handleSlotFrame(event) {
  const instance = slots.get(event.slot);
  if (instance && !hidden()) instance.handle(event);
  return true;
}
export function resumeSlots() { for (const instance of slots.values()) instance.subscribe(); }
export function suspendSlots() { for (const instance of slots.values()) instance.suspend(); }
export function disconnectSlots() { for (const instance of slots.values()) instance.disconnect(); }
export function resetSlots() { for (const instance of slots.values()) instance.reset(); }
export function __slotsForTest() { return [...slots.keys()]; }
