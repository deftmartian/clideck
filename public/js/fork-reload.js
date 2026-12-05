// Fork: the app's own reloads (a new build, a finished restore, the phone reload button) are not a stray Ctrl+W,
// so they skip the unload prompt (fork-unload-guard.js). One shot: the flag clears when the reload does not happen.
let skip = false;
export function unloadGuardSkipped() { return skip; }
export function skipUnloadGuardOnce() { skip = true; setTimeout(() => { skip = false; }, 2000); }
export function reloadApp(url) {
  skipUnloadGuardOnce();
  if (url) location.assign(url); else location.reload();
}
