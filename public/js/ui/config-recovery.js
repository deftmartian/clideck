import { store } from "../store.js";
import { toast } from "./toast.js";

// Fork: explain a blocked settings save. Recovery itself is `clideck config recover` (archives the
// original bytes, then writes a default config); the UI deliberately has no second recovery path.
let recoveryNotice;

function show(body) {
  recoveryNotice = toast.warn({
    id: "config-recovery",
    title: "Settings file needs recovery",
    body,   // the engine's message ends with the `clideck config recover` instruction
    duration: 0,
  });
}

export function initConfigRecovery() {
  store.on("config", (event) => {
    if (!event) return;   // local optimistic setters emit without an engine config event
    if (event.recovery?.message) show(event.recovery.message);
    else {
      recoveryNotice?.dismiss();
      recoveryNotice = null;
    }
  });
  store.on("config:updateFailed", (event) => {
    if (event.code === "config_recovery_required") show(event.error || "Settings were not saved.");
  });
}
