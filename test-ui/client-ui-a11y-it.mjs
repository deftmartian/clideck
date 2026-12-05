// IT — keyboard and focus behaviour added by the client-ui-fixes batch (T-190 JS half, T-157): the dock tab
// strips' roving tabindex, keyboard activation of sidebar rows, group headers, agent options and prompt rows, the
// four dialogs' focus trap and focus return, the sidebar menu button's aria-expanded, and the folder picker's keys.
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
const dom = installFakeDom();
const ws = installFakeWs();
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "Linux x86_64", userAgent: "", clipboard: {} } });
window.localStorage = localStorage;
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); if (id) el.id = id; parent.appendChild(el); return el; };
const list = mk("div", "list"); mk("div", "list-empty", list);
for (const id of ["tab-all", "tab-unread", "search", "search-clear", "notify-btn", "prompts-btn", "settings-btn", "unread-cnt", "conn", "conn-text", "save-ind", "proj-btn"]) mk("button", id);
const sideHead = document.createElement("div"); sideHead.className = "side-head"; const newWrap = document.createElement("div"); newWrap.className = "new-wrap"; sideHead.appendChild(newWrap); document.body.appendChild(sideHead);
const newBtn = mk("button", "new-btn"); newWrap.appendChild(newBtn);

const { store } = await import("../public/js/store.js");
const { connectWs } = await import("../public/js/ws.js");
const { initSidebar } = await import("../public/js/ui/sidebar.js");
const tabKeys = await import("../public/js/fork-tab-keys.js").catch(() => null);   // absent before this batch
const a11y = await import("../public/js/fork-a11y.js").catch(() => null);
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const sleep = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const key = (el, k, extra = {}) => { let prevented = false; bubbleFire(el, "keydown", { key: k, preventDefault() { prevented = true; }, ...extra }); return prevented; };
const pressDoc = (k, extra = {}) => { let prevented = false; dom.docFire("keydown", { key: k, target: document.activeElement, preventDefault() { prevented = true; }, stopPropagation() {}, ...extra }); return prevented; };

try {
  // ── dock tab strips: roving tabindex ──
  if (!tabKeys) ok("the tab-strip keyboard module exists", false);
  else {
    const strip = mk("div"); strip.setAttribute("role", "tablist");
    const tab = (id, on, closable = true) => {
      const el = document.createElement("div"); el.className = "cd-tab" + (on ? " on" : "") + (id === "T" ? " cd-tab-term" : ""); el.setAttribute("role", "tab"); el.setAttribute("aria-selected", String(on));
      if (id !== "T") el.dataset.itemId = id;
      el.clicks = 0; el.addEventListener("click", () => { el.clicks++; });
      if (closable) { const x = document.createElement("button"); x.className = "cd-tab-x"; x.closes = 0; x.addEventListener("click", () => { x.closes++; }); el.appendChild(x); }
      return el;
    };
    const build = () => { const k = tabKeys.focusedTabKey(strip); strip.replaceChildren(tab("T", false, false), tab("a", true), tab("b", false)); tabKeys.settleTabs(strip, k); };
    build();
    const tabs = () => strip._childList;
    ok("the selected tab is the one tab stop", tabs().map((t) => t.tabIndex).join() === "-1,0,-1");
    tabs()[1].focus();
    ok("ArrowRight moves focus to the next tab without selecting it", key(tabs()[1], "ArrowRight") && document.activeElement === tabs()[2] && tabs()[2].clicks === 0 && tabs()[2].tabIndex === 0 && tabs()[1].tabIndex === -1);
    key(tabs()[2], "ArrowRight");
    ok("ArrowRight wraps from the last tab to the first", document.activeElement === tabs()[0]);
    key(tabs()[0], "ArrowLeft");
    ok("ArrowLeft wraps from the first tab to the last", document.activeElement === tabs()[2]);
    key(tabs()[2], "Home");
    ok("Home goes to the first tab", document.activeElement === tabs()[0]);
    key(tabs()[0], "End");
    ok("End goes to the last tab", document.activeElement === tabs()[2]);
    key(tabs()[2], "Enter"); key(tabs()[2], " ");
    ok("Enter and Space select the focused tab", tabs()[2].clicks === 2);
    key(tabs()[1], "Delete");
    ok("Delete closes a document tab", tabs()[1].querySelector(".cd-tab-x").closes === 1);
    key(tabs()[0], "Delete");
    ok("Delete on the Terminal tab closes nothing", tabs()[0].querySelector(".cd-tab-x") === null);
    key(tabs()[1], "ArrowRight", { ctrlKey: true });
    ok("a modified arrow key is left alone", document.activeElement === tabs()[2]);
    tabs()[1].focus(); build();
    ok("a rebuild while a tab has focus hands focus to the rebuilt tab", document.activeElement === tabs()[1] && document.activeElement.dataset.itemId === "a");
    mk("button").focus(); const before = tabs().map((t) => t.tabIndex).join(); build();
    ok("a rebuild with focus elsewhere does not steal it", document.activeElement !== tabs()[1] && tabs().map((t) => t.tabIndex).join() === before);
    strip.remove();
  }

  // ── sidebar: rows, group headers, agent options ──
  connectWs(); await sleep(); initSidebar();
  store.applyEvent({ type: "config", config: { projects: [], commands: [{ id: "my-agent", label: "My Agent", icon: "terminal", command: "my-agent", enabled: true, isAgent: true, canResume: false, env: {} }] } });
  store.applyEvent({ type: "session.created", sessionId: "A", provider: "codex", cwd: "/work", name: "Alpha", live: true, pid: 10 });
  store.applyEvent({ type: "session.created", sessionId: "B", provider: "codex", cwd: "/work", name: "Beta", live: true, pid: 11 });
  await sleep();
  {
    const row = document.querySelector('.row[data-id="B"]');
    ok("a session row is a focusable button", row.getAttribute("role") === "button" && row.tabIndex === 0);
    key(row, "Enter");
    ok("Enter on a row selects its session", store.activeId === "B");
    store.select("A"); key(row, " ");
    ok("Space on a row selects its session", store.activeId === "B" && row.getAttribute("aria-current") === "true" && document.querySelector('.row[data-id="A"]').getAttribute("aria-current") === null);
    const inner = row.querySelector("button");
    let selected = false; const off = store.on("active", () => { selected = true; });
    store.select("A"); selected = false; key(row, "Enter", { target: inner });
    off();
    ok("a key that comes from a button inside a row is not taken", selected === false);
    const head = document.querySelector(".group-head");
    ok("a group header is a button that says whether it is expanded", head.getAttribute("role") === "button" && head.tabIndex === 0 && head.getAttribute("aria-expanded") === "true");
    key(head, "Enter");
    ok("Enter collapses the group and updates aria-expanded", head._cls.has("collapsed") && head.getAttribute("aria-expanded") === "false");
    key(head, " ");
    ok("Space expands it again", !head._cls.has("collapsed") && head.getAttribute("aria-expanded") === "true");
    const rowsList = document.getElementById("list");
    const spy = []; const orig = document.createElement;
    key(rowsList, "ArrowDown", { target: head });
    ok("ArrowDown from a header moves to the next row", document.activeElement && document.activeElement._cls.has("row"));
  }
  {
    newBtn._fire("click", { currentTarget: newBtn, detail: 1 }); await sleep();
    const opts = [...document.querySelectorAll(".pv-opt")].filter((o) => !o._cls.has("pv-missing"));
    ok("agent options are focusable buttons", opts.length > 0 && opts.every((o) => o.getAttribute("role") === "button" && o.tabIndex === 0));
    ok("the custom agent option is one too", [...document.querySelectorAll(".pv-opt")].some((o) => /My Agent/.test(o.textContent) && o.tabIndex === 0));
    const missing = [...document.querySelectorAll(".pv-opt.pv-missing")];
    ok("a missing agent's option is not a tab stop of its own", missing.every((o) => o.tabIndex !== 0));
  }

  // ── sidebar menu buttons: aria-expanded follows the menu ──
  {
    const gmenu = document.querySelector(".group-head .g-icon[aria-haspopup=menu]");
    gmenu._fire("click"); await sleep(30);
    const opened = gmenu.getAttribute("aria-expanded");
    gmenu._fire("click"); await sleep(30);
    ok("the group menu button reports the menu open, then closed on a second press", opened === "true" && gmenu.getAttribute("aria-expanded") === "false");
    const rmenu = document.querySelector('.row[data-id="A"] [aria-haspopup=menu]');
    if (rmenu) {
      rmenu._fire("click"); await sleep(30); rmenu._fire("click"); await sleep(30);
      ok("the row menu button resets the same way", rmenu.getAttribute("aria-expanded") === "false");
    }
    pressDoc("Escape"); await sleep(10);
    // A plugin action that never answers must not leave the project menu button dead: the menu opens without it.
    const { registerAction } = await import("../public/js/ui/action-registry.js");
    const { closeMenu } = await import("../public/js/ui/menu.js");
    const off = registerAction("slowplug", { id: "slow", label: "Slow", placements: ["project.menu"], hasWhen: true }, () => new Promise(() => {}));
    store.applyEvent({ type: "config", config: { projects: [{ id: "pr", name: "Proj", path: "/p" }] } }); await sleep(10);
    const pbtn = document.querySelector('.project.is-project .g-icon[aria-haspopup=menu]');
    pbtn._fire("click"); await sleep(1800);
    ok("a plugin action that never answers does not keep the project menu from opening", !!document.querySelector(".menu") && pbtn.getAttribute("aria-expanded") === "true");
    closeMenu(); await sleep(30);
    ok("and closing it resets aria-expanded", pbtn.getAttribute("aria-expanded") === "false");
    // The group goes away while the plugin is still being asked: nothing opens, and the button is not left "open".
    pbtn._fire("click"); await sleep(5);
    ok("the button reads open while the plugin is asked", pbtn.getAttribute("aria-expanded") === "true");
    store.applyEvent({ type: "config", config: { projects: [] } }); await sleep(1800);
    ok("a group removed meanwhile leaves its button reset, not stuck open", pbtn.getAttribute("aria-expanded") === "false" && !document.querySelector(".menu"));
    off();
  }

  // ── dialogs: role, trap, return ──
  const dialog = async (name, open, close, modalSel) => {
    const opener = mk("button"); opener.focus();
    open(); await sleep(30);
    const modal = document.querySelector(modalSel);
    ok(`${name}: the modal is a named, modal dialog`, modal && modal.getAttribute("role") === "dialog" && modal.getAttribute("aria-modal") === "true" && !!modal.getAttribute("aria-label"));
    ok(`${name}: focus moves into the dialog when it opens`, modal.contains(document.activeElement));
    const overlay = modal.parentNode;
    const focusables = modal.querySelectorAll("button, input, select, textarea, a").filter((e) => !e.disabled && e.tabIndex !== -1);
    const first = focusables[0], last = focusables[focusables.length - 1];
    last.focus(); let held = false; overlay._fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { held = true; } });
    ok(`${name}: Tab from the last control wraps to the first`, held && document.activeElement === first);
    first.focus(); held = false; overlay._fire("keydown", { key: "Tab", shiftKey: true, preventDefault() { held = true; } });
    ok(`${name}: Shift+Tab from the first control wraps to the last`, held && document.activeElement === last);
    mk("button").focus(); held = false; overlay._fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { held = true; } });
    ok(`${name}: Tab with focus outside the modal brings it back in`, held && modal.contains(document.activeElement));
    close(); await sleep(250);
    ok(`${name}: closing hands focus back to what opened it`, document.activeElement === opener);
  };
  store.applyEvent({ type: "session.created", sessionId: "T", provider: "shell", cwd: "/t", name: "Term", live: true, pid: 12 });
  store.select("T");
  const settings = await import("../public/js/ui/settings.js");
  await dialog("Settings", () => settings.openSettings(), () => settings.closeSettings(), ".set-modal");
  const prompts = await import("../public/js/ui/prompts.js");
  await dialog("Prompts", () => prompts.openPromptLibrary(), () => document.querySelector(".pl-x")._fire("click"), ".pl-modal");
  const themePicker = await import("../public/js/ui/theme-picker.js");
  await dialog("Theme picker", () => themePicker.openThemePicker("T"), () => document.querySelector(".tp-x")._fire("click"), ".tp-modal");
  const folders = await import("../public/js/ui/folder-picker.js");
  const fpExports = Object.keys(folders);
  const openFp = () => folders.openFolderPicker("/x", () => {});
  await dialog("Folder picker", openFp, () => pressDoc("Escape"), ".fp-modal");

  // ── a dialog opened from a menu item hands focus back to what the menu came from ──
  {
    const trigger = mk("button"); trigger.focus(); dom.docFire("focusin", { target: trigger });
    const menu = mk("div"); menu.className = "menu"; const item = mk("button", null, menu); item.focus();
    themePicker.openThemePicker("T"); await sleep(30);
    menu.remove(); document.querySelector(".tp-x")._fire("click"); await sleep(250);
    ok("the theme picker opened from a menu item returns focus to the menu's trigger", document.activeElement === trigger);
  }

  // ── Escape in a folder picker opened over Settings closes only the picker ──
  {
    settings.openSettings(); await sleep(30);
    const browse = mk("button"); const browseHost = document.querySelector(".set-modal"); browseHost.appendChild(browse); browse.focus();
    folders.openFolderPicker("/x", () => {}); await sleep(30);
    pressDoc("Escape"); await sleep(250);
    ok("Escape closes the picker and leaves Settings open", !document.querySelector(".fp-modal") && !!document.querySelector(".set-modal"));
    ok("focus returns to the control that opened the picker", document.activeElement === browse);
    settings.closeSettings(); await sleep(250);
  }

  // ── the recovery window traps Tab like the other dialogs ──
  {
    const { recoverEditor } = await import("../public/js/ui/files.js");
    const opener = mk("button"); opener.focus();
    recoverEditor("/w/notes.md", "unsaved text", "\n"); await sleep(30);
    const modal = document.querySelector(".files-recovery section"), overlay = modal.parentNode;
    const items = modal.querySelectorAll("button, textarea").filter((e) => !e.hidden && !(e.parentNode && e.parentNode.hidden));
    ok("the recovery window is a dialog with a name", modal.getAttribute("role") === "dialog" && modal.getAttribute("aria-modal") === "true" && !!modal.getAttribute("aria-label"));
    items[items.length - 1].focus(); let held = false;
    overlay._fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { held = true; } });
    ok("recovery: Tab from the last control wraps to the first", held && document.activeElement === items[0]);
    mk("button").focus(); held = false;
    overlay._fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { held = true; } });
    ok("recovery: Tab with focus outside the window brings it back in", held && modal.contains(document.activeElement));
    let escaped = false; overlay._fire("keydown", { key: "Escape", preventDefault() { escaped = true; } });
    ok("Escape does not close the recovery window", !escaped && !!document.querySelector(".files-recovery"));
    [...modal.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Close recovery")._fire("click");
    [...modal.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Close anyway")._fire("click"); await sleep(10);
    ok("closing hands focus back to what had it", !document.querySelector(".files-recovery") && document.activeElement === opener);
  }

  // ── prompt rows ──
  {
    store.applyEvent({ type: "config", config: { prompts: [{ id: "p1", name: "Intro", text: "hello" }, { id: "p2", name: "Outro", text: "bye" }] } });
    prompts.openPromptLibrary(); await sleep(30);
    const rows = [...document.querySelectorAll(".pl-row")];
    ok("a prompt row is a focusable button named for what it does", rows.length === 2 && rows.every((r) => r.getAttribute("role") === "button" && r.tabIndex === 0) && /Intro/.test(rows[0].getAttribute("aria-label")));
    ws.clear(); key(rows[1], "Enter"); await sleep(30);
    ok("Enter on a prompt row pastes it and closes the library", ws.sent.some((m) => m.type === "input" && /bye/.test(String(m.data))));
    prompts.openPromptLibrary(); await sleep(30);
    const again = [...document.querySelectorAll(".pl-row")];
    key(again[0], "ArrowDown", { target: again[0] });
    ok("ArrowDown moves between prompt rows", document.activeElement === again[1]);
    const edit = again[0].querySelector(".pl-edit"); let pasted = false; ws.clear();
    key(again[0], "Enter", { target: edit });
    ok("a key from a row's own Edit button does not paste the prompt", !ws.sent.some((m) => m.type === "input"));
    document.querySelector(".pl-x")._fire("click"); await sleep(250);
  }

  // ── folder picker keys ──
  {
    const rowsFor = () => document.querySelectorAll(".fp-row");
    const fpOpen = openFp; fpOpen(); await sleep(20);
    const listing = ws.last("dirs.list");
    ok("the folder picker asks for a listing when it opens", !!listing);
    store.applyEvent({ type: "dirs.list.result", path: listing.path, success: true, entries: [{ name: "alpha", path: "/x/alpha" }, { name: "beta", path: "/x/beta" }], parent: "/" });
    await sleep(10);
    const fp = rowsFor();
    ok("directories are rows", fp.length >= 2);
    if (fp.length >= 2) {
      const named = fp.filter((r) => /alpha|beta/.test(r.textContent));
      named[0].focus(); pressDoc("ArrowDown");
      ok("ArrowDown moves down the folder list", document.activeElement === named[1]);
      pressDoc("ArrowUp");
      ok("ArrowUp moves back", document.activeElement === named[0]);
    }
    const newBtnFp = document.querySelector(".fp-newbtn, .fp-new");
    if (newBtnFp) {
      newBtnFp._fire("click"); await sleep(5);
      const input = document.querySelector(".fp-newrow input");
      ok("the new-folder row opens an input", !!input);
      if (input) { input.focus(); let handled = pressDoc("ArrowDown", { target: input }); ok("arrow keys typed in the new-folder name are not taken by the list", handled === false); }
    }
    const stray = document.querySelector(".fp-newrow input"); if (stray) key(stray, "Escape");
    ok("Escape typed in the new-folder name is left to that field, not the picker", !!document.querySelector(".fp-modal"));
    document.activeElement = document.body; pressDoc("Escape"); await sleep(250);
    ok("Escape closes the folder picker", !document.querySelector(".fp-modal"));
  }

  // ── keyboardActivate and arrowNavigate on their own ──
  if (!a11y) ok("the keyboard helper module exists", false);
  else {
    const el = mk("div"); let clicks = 0; el.addEventListener("click", () => clicks++);
    a11y.keyboardActivate(el, { label: "Go" });
    key(el, "Enter"); key(el, " "); key(el, "a"); key(el, "Enter", { ctrlKey: true }); key(el, "Enter", { isComposing: true });
    ok("keyboardActivate: Enter and Space only, never while composing or with a modifier", clicks === 2 && el.getAttribute("aria-label") === "Go" && el.getAttribute("role") === "button");
  }
} catch (error) {
  checks.push(["threw", false]); console.log("  FAIL (threw) " + (error && error.stack || error));
}
const failed = checks.filter(([, pass]) => !pass);
console.log(failed.length ? `\n✗ ${failed.length} failed` : `\n✓ ${checks.length} passed, 0 failed`);
process.exit(failed.length ? 1 : 0);
