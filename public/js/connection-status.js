// Connection presentation only. ws.js owns every retry and the active socket.
import { reloadApp } from "./fork-reload.js";   // fork: reload without the unload prompt
import { FORK_PROTOCOL } from './terminal-shared.js';
let banner;
let shown = '';
export function connectionStatus(state, retry) {
  if (!banner) {
    banner = document.createElement('aside'); banner.className = 'connection-status';
    banner.setAttribute('role','status'); document.body.appendChild(banner);
  }
  // 'stale' is the engine banner's to explain (sidebar.js); this one stays out of its way.
  banner.hidden = state === 'connected' || state === 'stale';
  // Each retry reports 'connecting'; keep a diagnosis (and the focused button) on screen instead of flickering.
  // 'offline' is no diagnosis once the browser says it is online again: the retry is under way.
  const diagnosed = shown && shown !== 'connecting' && shown !== 'connected' && !(shown === 'offline' && navigator.onLine !== false);
  if (state === 'connecting' && diagnosed) return;
  if (state === shown) return;
  shown = state;
  if (banner.hidden) return;
  const labels = {connecting:'Connecting…',offline:'You are offline. Drafts stay here.',auth:'Sign in again to reconnect.',incompatible:'CliDeck was updated. Reload this page.',unavailable:'Unable to reach CliDeck. Retrying…'};
  banner.replaceChildren(document.createTextNode(labels[state] || labels.unavailable));
  const button = document.createElement('button');
  button.textContent = state === 'auth' ? 'Sign in' : state === 'incompatible' ? 'Reload' : 'Retry';
  button.onclick = state === 'auth' ? () => reloadApp('/') : state === 'incompatible' ? () => reloadApp() : retry;
  banner.appendChild(button);
}
export async function diagnoseConnection(signal) {
  if (navigator.onLine === false) return 'offline';
  try {
    const response = await fetch('/api/health',{cache:'no-store',credentials:'same-origin',redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
    if (response.type === 'opaqueredirect' || [401,403].includes(response.status) || (response.status >= 300 && response.status < 400)) return 'auth';
    if (!response.ok) return 'unavailable';
    if (!response.headers.get('content-type')?.includes('application/json')) return 'auth';
    const status = await response.json();
    return status.protocol === FORK_PROTOCOL ? 'unavailable' : 'incompatible';
  } catch { return navigator.onLine === false ? 'offline' : 'unavailable'; }
}
