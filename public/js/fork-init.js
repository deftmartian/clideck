// Fork features, initialized in this order after upstream's components and before connectWs().
// app.js carries only the import and the initFork() call.
import { initFilesDock } from "./fork-files-dock.js";
import { initMobile } from "./fork-mobile.js";
import { registerPwa } from "./pwa.js";
import { initClipboard } from "./fork-clipboard.js";
import { initAttachmentDrop } from "./ui/attachments.js";
import { initHistoryRetention } from "./ui/history-retention.js";
import { initConfigRecovery } from "./ui/config-recovery.js";
import { initSideShells } from "./fork-side-terminal.js";
import { initCodeView } from "./fork-code-view.js";
import { initUnloadGuard } from "./fork-unload-guard.js";
import { initChangesView } from "./fork-changes-view.js";
import { initMarkdownEdit } from "./fork-markdown-edit.js";
import { initDocTabs } from "./fork-doc-tabs.js";
import { initGitTabs } from "./fork-git-tabs.js";

// The engine banner (upstream markup, shown by sidebar.js) has no sibling before it that CSS can style, and a
// body:has() selector is re-checked on every DOM mutation (Firefox timed out refreshing 2000 rows with it). One
// observer on that element mirrors its [hidden] state as a body class instead.
function trackEngineBanner() {
  const banner = document.getElementById("engine-banner");
  if (!banner) return;
  const sync = () => document.body.classList.toggle("engine-banner-on", !banner.hidden);
  new MutationObserver(sync).observe(banner, { attributes: true, attributeFilter: ["hidden"] });
  sync();
}

export function initFork() {
  trackEngineBanner();
  initMobile();
  initFilesDock();
  initClipboard();
  initAttachmentDrop();
  initHistoryRetention();
  initConfigRecovery();
  initGitTabs();   // before side shells: its tab-menu caption leads the extra rows
  initSideShells();
  initCodeView();
  initUnloadGuard();
  initChangesView();
  initMarkdownEdit();
  initDocTabs();
  registerPwa();
}
