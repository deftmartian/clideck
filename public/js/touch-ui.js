const TOUCH_UI_MODE_STORAGE_KEY = 'clideck.touchUiMode';
const TOUCH_FIRST_MEDIA = '(hover: none) and (pointer: coarse)';

const VALID_MODES = new Set(['auto', 'desktop', 'touch']);
const listeners = new Set();
let capabilityQuery = null;
let initialized = false;
let mode = readStoredMode();

function normalizeMode(value) {
  return VALID_MODES.has(value) ? value : 'auto';
}

function readStoredMode() {
  try { return normalizeMode(window.localStorage.getItem(TOUCH_UI_MODE_STORAGE_KEY)); }
  catch { return 'auto'; }
}

function notify() {
  const enabled = isTouchUiEnabled();
  for (const listener of listeners) listener(enabled, mode);
}

function init() {
  if (initialized) return;
  initialized = true;
  capabilityQuery = window.matchMedia?.(TOUCH_FIRST_MEDIA) || null;
  capabilityQuery?.addEventListener?.('change', () => {
    if (mode === 'auto') notify();
  });
  window.addEventListener('storage', event => {
    if (event.key !== TOUCH_UI_MODE_STORAGE_KEY) return;
    const next = normalizeMode(event.newValue);
    if (next === mode) return;
    mode = next;
    notify();
  });
}

export function getTouchUiMode() {
  return mode;
}

// The one answer to "is this the phone layout": the Desktop/Phone override when one is set, else the device's
// own capability. The layout also decides what a launched agent is told (Grok's minimal mode) and whether
// selecting a session focuses the terminal, so every caller asks here rather than asking the media query itself.
export function isTouchUiEnabled() {
  init();
  if (mode === 'desktop') return false;
  if (mode === 'touch') return true;
  return capabilityQuery?.matches === true;
}

export function setTouchUiMode(value) {
  const next = normalizeMode(value);
  if (next === mode) return;
  mode = next;
  try {
    if (next === 'auto') window.localStorage.removeItem(TOUCH_UI_MODE_STORAGE_KEY);
    else window.localStorage.setItem(TOUCH_UI_MODE_STORAGE_KEY, next);
  } catch {}
  notify();
}

export function onTouchUiChange(listener) {
  init();
  listeners.add(listener);
  return () => listeners.delete(listener);
}
