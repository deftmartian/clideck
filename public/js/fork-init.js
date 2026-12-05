// Fork features, initialized in this order after upstream's components and before connectWs().
// app.js carries only the import and the initFork() call.
import { initFiles } from "./ui/files.js";
import { initMobile } from "./fork-mobile.js";
import { registerPwa } from "./pwa.js";
import { initClipboard } from "./fork-clipboard.js";
import { initHistoryRetention } from "./ui/history-retention.js";
import { initConfigRecovery } from "./ui/config-recovery.js";
import { initSideShells } from "./fork-side-terminal.js";
import { initCodeView } from "./fork-code-view.js";
import { initUnloadGuard } from "./fork-unload-guard.js";
import { initChangesView } from "./fork-changes-view.js";
import { initMarkdownEdit } from "./fork-markdown-edit.js";
import { initDocTabs } from "./fork-doc-tabs.js";

export function initFork() {
  initMobile();
  initFiles();
  initClipboard();
  initHistoryRetention();
  initConfigRecovery();
  initSideShells();
  initCodeView();
  initUnloadGuard();
  initChangesView();
  initMarkdownEdit();
  initDocTabs();
  registerPwa();
}
