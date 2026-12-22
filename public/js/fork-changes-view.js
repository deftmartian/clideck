// Fork: the read-only Changes view. A per-session workspace tab (opened from the terminal header, replacing the Git
// Changes plugin's button) listing every changed file with its status, +/- counts and staged / unstaged / untracked
// marks, and a highlighted diff per file (unified or side by side) drawn by @codemirror/merge from a lazily loaded bundle
// (tools/code-merge-entry.js -> /vendor/code/merge.js). The server half is src/fork/changes.js; the browser names only
// the session, a repository id and a worktree id from the server's own lists, and a path from its changed-file list
// (see that file for the confinement rules). The one free path, `from`, only chooses where to look for repositories.
//
// Also routes `clideck show --kind diff` through the same file sections (initChangesView registers the viewer).
// Nothing here is global: keys work only while focus is inside the view, and nothing is registered on window.
import { store } from "./store.js";
import { openWorkspaceTab } from "./ui/content-dock.js";
import { registerRestorer } from "./fork-groups.js";
import { registerAction, setActionFilter } from "./ui/action-registry.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { renderDiff } from "./ui/content-renderers.js";
import { createBundleLoader, fetchJson, storageGet, storageSet } from "./fork-util.js";
import { t, parsePatch, buildPatchBody, paintPatchTokens, fileCard, noteCard, counts } from "./fork-diff-ui.js";
import { createChangesDom, noteBar, cardFor, renderFileList, renderEmptyState, renderNotices, renderFooter, renderFatal, paintPin, shortBranch, SCOPES } from "./changes/chrome.js";
import { createNavigation } from "./changes/navigation.js";
import { createRepoPicker } from "./changes/repos.js";
import { treeOrder } from "./changes/tree.js";

const POLL_MS = 3000;
const NARROW = 760;
const MODE_KEY = "clideck.changesMode", WRAP_KEY = "clideck.changesWrap", TREE_KEY = "clideck.changesFileTree";
const PINNED_ID = "changes-pinned";

// `clideck changes` (POST /api/changes/open -> changes.open): the request waits here, per session and tab kind
// ("live" | "pinned"), until that tab's view exists; a view already mounted takes it at once. Agent opens never
// write a preference: the repository pick and the base stay what the user last chose.
const pending = new Map();   // `${sessionId}:${kind}` -> request
const mounted = new Map();   // `${sessionId}:${kind}` -> root
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
export function cleanRequest(raw) {
  if (!raw || typeof raw !== "object" || !/^[0-9a-f]{16}$/.test(raw.repo || "")) return null;
  const out = { repo: raw.repo, repoName: text(raw.repoName, 200), repoPath: text(raw.repoPath, 4096), file: text(raw.file, 4096), split: raw.split === true };
  if (raw.mode === "pinned") {
    if (!OID.test(raw.from || "") || !OID.test(raw.to || "") || raw.from.length !== raw.to.length) return null;
    return { ...out, mode: "pinned", from: raw.from, to: raw.to, label: text(raw.label, 80), mergeFirstParent: raw.mergeFirstParent === true };
  }
  if (raw.mode !== "live") return null;
  return { ...out, mode: "live", scope: SCOPES.some(([id]) => id === raw.scope) ? raw.scope : "", base: text(raw.base, 200) };
}
const baseKey = (repo) => "clideck.changesBase." + repo;
const repoPickKey = (sessionId) => "clideck.changesRepo:" + sessionId;
function readPick(sessionId) {
  try {
    const value = JSON.parse(storageGet(repoPickKey(sessionId)) || "null");
    const text = (key) => (value && typeof value[key] === "string" ? value[key] : "");
    return { id: text("id"), from: text("from"), path: text("path") };
  } catch { return { id: "", from: "", path: "" }; }
}

const mergeBundle = createBundleLoader(() => import(new URL("/vendor/code/merge.js", document.baseURI).href));
// Test seam: the fake DOM cannot run CodeMirror, so tests inject a stand-in (or a failing loader).
export function __setMergeBundleLoader(fn) { mergeBundle.setLoader(fn); }

// A view opens up to a dozen files at once, and the server answers `busy` past six concurrent requests:
// file requests wait their turn here, and a busy answer is retried.
const MAX_FILE_REQUESTS = 3, BUSY_RETRIES = 6;
let fileSlots = 0; const fileQueue = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function slot(task) {
  if (fileSlots >= MAX_FILE_REQUESTS) await new Promise((resolve) => fileQueue.push(resolve));
  fileSlots++;
  try { return await task(); } finally { fileSlots--; const next = fileQueue.shift(); if (next) next(); }
}
async function api(route, params) {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ""))).toString();
  const url = "/api/changes/" + route + "?" + qs;
  for (let attempt = 0; ; attempt++) {
    try { return await (route === "file" ? slot(() => fetchJson(url)) : fetchJson(url)); }
    catch (error) { if (!error.retry || attempt >= BUSY_RETRIES) throw error; await sleep(250 * (attempt + 1)); }
  }
}

const headSig = (m) => JSON.stringify([m.status, m.additions, m.deletions, m.flags, m.mode, m.oldPath]);
const placeholderHeight = (meta) => Math.min(560, 70 + (meta.additions + meta.deletions) * 19);

// `pinned`: true for the pinned tab (a fixed commit or range from `clideck changes --commit/--range`). It has no
// repository, worktree, scope or base control, never polls, restores nothing after a reload and writes no preference.
function buildChanges(session, { focus = false, pinned = false } = {}) {
  const sessionId = session.id;
  const kind = pinned ? "pinned" : "live", key = sessionId + ":" + kind;
  const dom = createChangesDom();
  const { root, scroll, sectionsEl, list, scrim } = dom;
  if (pinned) root.classList.add("pinned");

  const prefs = {
    mode: storageGet(MODE_KEY) === "split" ? "split" : "unified",
    wrap: storageGet(WRAP_KEY) === null ? null : storageGet(WRAP_KEY) === "1",
    tree: storageGet(TREE_KEY) === "1",   // List is the default
  };
  const pick = pinned ? { id: "", from: "", path: "" } : readPick(sessionId);
  // agentPick: the repository came from `clideck changes`, so it is not the user's pick and is never stored.
  // request: an agent's scope / base, applied when the repository's info arrives. jump: a file to show after the
  // first listing. pinned: { from, to, label, repoName, mergeFirstParent } of the pinned tab.
  const st = { info: null, repo: pick.id, from: pick.from, pickPath: pick.path, repos: null, wt: "", scope: null, base: "", summary: null, revision: "", scopeByTree: new Map(), narrow: false, filter: "",
    collapsed: new Set(), agentPick: false, request: null, jump: "", pinned: null };
  const sections = new Map();
  // The one order of files for the active layout: the server's (List) or the tree's (Tree). The sections, the
  // "first twelve open" rule and Alt+Up/Down all follow it, so the next file is the next row of the list.
  const displayFiles = (files) => (prefs.tree ? treeOrder(files) : files);
  let disposed = false, timer = null, refreshing = false, again = false, failures = 0, seq = 0, io = null, checkedAt = null, inflight = "";
  let startSeq = 0, reposSeq = 0, pickerOpen = false, chooserHost = null;

  const effectiveMode = () => (st.narrow ? "unified" : prefs.mode);
  const effectiveWrap = () => (prefs.wrap === null ? st.narrow : prefs.wrap);
  const ordered = () => [...sectionsEl.children].map((el) => sections.get(el.dataset.path)).filter(Boolean);
  const inView = (section) => {
    const r = section.card.el.getBoundingClientRect(), s = scroll.getBoundingClientRect();
    return !s.height || (r.top < s.bottom + 800 && r.bottom > s.top - 800);
  };

  function destroyBody(section) {
    if (section.controller) { try { section.controller.destroy(); } catch {} section.controller = null; }
    section.patch = null; section.hostEl = null;
  }
  const dropSection = (section) => {
    if (io) io.unobserve(section.card.el);
    destroyBody(section); section.seq++; section.card.el.remove(); sections.delete(section.meta.path);
  };
  const cardBody = (section, node) => { section.card.body.replaceChildren(node); section.card.body.style.minHeight = ""; };

  function fail(section, error) {
    section.state = "error";
    // A pinned tab's repository id is gone (the engine restarted): only a new `clideck changes` names it again, so a
    // Retry here could never succeed.
    if (pinned && error && error.code === "bad_repo") {
      cardBody(section, noteCard("Couldn’t load this file", ["This pinned diff has expired; run `clideck changes` again."]));
      return;
    }
    const box = noteCard("Couldn’t load this file", [error && error.message ? error.message : "Try again."]);
    const retry = t("button", "chg-btn chg-retry", "Retry"); retry.type = "button";
    retry.addEventListener("click", () => { section.state = "idle"; ensure(section); });
    box.append(retry); cardBody(section, box);
  }

  async function ensure(section) {
    if (disposed || section.state === "loading" || section.state === "ready" || !section.card.isOpen()) return;
    section.state = "loading";
    if (!section.card.body.firstChild) {
      section.card.body.append(t("div", "chg-loading", "Loading…"));
      section.card.body.style.minHeight = placeholderHeight(section.meta) + "px";
    }
    await load(section, false);
  }

  const nav = createNavigation({ root, scroll, sectionsEl, rows: dom.rows, sections, ordered, ensure, isDisposed: () => disposed });

  function makeSection(meta, index) {
    const small = meta.additions + meta.deletions <= 600;
    const section = { meta, state: "idle", controller: null, sig: "", userOpen: undefined, seq: 0, patch: null, card: null, hostEl: null };
    const open = index < 12 && small;
    section.card = fileCard(meta, { open, onToggle: (value) => { section.userOpen = value; if (value) ensure(section); } });
    section.card.el.dataset.path = meta.path;
    section.defaultOpen = open;
    sections.set(meta.path, section);
    if (io) io.observe(section.card.el);
    return section;
  }

  async function load(section, isRefresh, force = "") {
    const id = ++section.seq;
    let data;
    try { data = await call("file", { wt: st.wt, ...scopeParams(), path: section.meta.path, ...(force ? { format: force } : {}) }); }
    catch (error) { if (id === section.seq && !disposed) fail(section, error); return; }
    if (id !== section.seq || disposed) return;
    try { await show(section, data, isRefresh, id); }
    catch (error) { if (id === section.seq && !disposed) fail(section, error); }
  }

  async function show(section, data, isRefresh, id) {
    const changed = isRefresh && section.loadedSig && section.loadedSig !== data.sig;
    if (data.kind === "text") {
      let b = null;
      try { b = await mergeBundle.load(); } catch {}
      if (id !== section.seq || disposed) return;
      if (!b || typeof b.openDiff !== "function") { await load(section, isRefresh, "patch"); return; }
      const oldText = data.old == null ? "" : data.old, newText = data.new == null ? "" : data.new;
      if (section.controller && isRefresh) {
        section.controller.update(oldText, newText);
      } else {
        destroyBody(section);
        const host = t("div", "chg-cm"); cardBody(section, host); section.hostEl = host;
        let controller;
        try {
          controller = await b.openDiff({ parent: host, name: data.path, oldText, newText, mode: effectiveMode(), wrap: effectiveWrap(), onHeight: () => nav.restore() });
        } catch { if (id === section.seq && !disposed) await load(section, isRefresh, "patch"); return; }
        if (id !== section.seq || disposed) { controller.destroy(); return; }
        section.controller = controller;
        const notes = noteBar(data);
        if (notes) section.card.body.insertBefore(notes, host);
      }
    } else if (data.kind === "patch") {
      destroyBody(section);
      const parsed = parsePatch(data.patch)[0] || { hunks: [], name: data.path };
      const body = buildPatchBody(parsed);
      const wrap = t("div", "chg-patch-wrap");
      wrap.append(t("div", "chg-fallback", "Patch view \u00b7 too large or too wide for the highlighted diff"), body);
      cardBody(section, wrap); section.patch = { body };
      mergeBundle.load().then((b) => { if (id === section.seq && !disposed && b.highlightSnippets) return paintPatchTokens({ ...parsed, name: data.path }, b.highlightSnippets); }).catch(() => {});
    } else {
      destroyBody(section); cardBody(section, cardFor(data));
    }
    section.state = "ready"; section.loadedSig = data.sig;
    if (changed) { section.card.updated.hidden = false; clearTimeout(section.pillTimer); section.pillTimer = setTimeout(() => { section.card.updated.hidden = true; }, 10000); }
    if (section.meta.sig && data.sig && section.meta.sig !== data.sig && !disposed) refresh();
    nav.ensureAnchor();
    nav.markActive();
  }

  const paintList = () => renderFileList(dom, st.summary, st.filter, nav.getActivePath(), (path) => {
    nav.goToFile(path); list.classList.remove("open"); scrim.classList.remove("open");
  }, { tree: prefs.tree, collapsed: st.collapsed, onToggle: toggleDir });

  // A folder opens or closes by its real path. The list is drawn again, so a keyboard user's focus goes back to the
  // same folder's button (found by data-dir, never by a selector built from the path).
  // While a filter is typed every folder is drawn open (renderFileList disables the toggles), so a toggle that got
  // through anyway changes nothing.
  function toggleDir(path) {
    if (st.filter.trim()) return;
    const active = document.activeElement;
    const had = !!active && !!active.closest && active.closest(".chg-dir-row") && active.closest(".chg-dir-row").dataset.dir === path;
    if (st.collapsed.has(path)) st.collapsed.delete(path); else st.collapsed.add(path);
    paintList();
    if (!had) return;
    const row = [...dom.rows.children].find((el) => el.dataset.dir === path);
    const button = row && row.querySelector(".chg-dir-btn");
    if (button) button.focus({ preventScroll: true });
  }

  function paintView() {
    for (const [b, on] of [[dom.listButton, !prefs.tree], [dom.treeButton, prefs.tree]]) { b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
  }
  function setTree(on) {
    if (prefs.tree === on) return;
    prefs.tree = on; storageSet(TREE_KEY, on ? "1" : "0"); paintView();
    if (st.summary) reconcile(st.summary); else paintList();   // the sections take the new order too
  }

  function reconcile(summary) {
    const anchor = nav.captureAnchor();
    st.summary = summary; st.revision = summary.revision;
    const keep = new Set(summary.files.map((f) => f.path));
    for (const section of [...sections.values()]) if (!keep.has(section.meta.path)) dropSection(section);
    displayFiles(summary.files).forEach((meta, index) => {
      let section = sections.get(meta.path);
      if (!section) section = makeSection(meta, index);
      else {
        const sigChanged = section.meta.sig !== meta.sig;
        const headChanged = headSig(section.meta) !== headSig(meta);
        section.meta = meta;
        if (headChanged) section.card.repaint(meta);
        if (sigChanged && section.state === "ready") {
          if (section.card.isOpen()) load(section, true);
          else { section.state = "idle"; destroyBody(section); section.card.body.replaceChildren(); section.card.updated.hidden = false; }
        } else if (sigChanged && section.state === "error") section.state = "idle";
      }
      const at = sectionsEl.children[index];
      if (at !== section.card.el) sectionsEl.insertBefore(section.card.el, at || null);
    });
    renderEmptyState(dom.empty, st.scope, summary);
    renderNotices(dom.notice, summary);
    paintList();
    for (const section of sections.values()) if (section.state === "idle" && section.card.isOpen() && inView(section)) ensure(section);
    nav.restore(anchor);
    nav.markActive();
  }

  // What every summary and file request names: a live scope and base, or the pinned pair of commit ids.
  const scopeParams = () => (pinned
    ? { scope: "pinned", from: st.pinned ? st.pinned.from : "", to: st.pinned ? st.pinned.to : "" }
    : { scope: st.scope, base: st.base });

  async function refresh(manual) {
    if (disposed || !st.info) return;
    const params = scopeParams();
    const flight = [st.repo, st.wt, params.scope, params.base, params.from, params.to].join("\0");
    if (refreshing && flight === inflight) { if (manual === "force") again = "force"; else if (!again) again = true; return; }
    refreshing = true; inflight = flight;
    const mine = ++seq;
    try {
      const summary = await call("summary", { wt: st.wt, ...params });
      if (disposed || mine !== seq) return;
      checkedAt = Date.now(); failures = 0;
      if (summary.revision !== st.revision || manual === "force") reconcile(summary);
      paintBranch();
      renderFooter(dom.foot, st.summary, st.scope, checkedAt, "");
      takeJump();
    } catch (error) {
      if (disposed || mine !== seq) return;   // includes a dropped pick: call() has restarted the view
      failures++;
      if (!st.summary) renderFatal(dom, error, () => refresh(), pinned ? null : chooser, { pinned });
      else renderFooter(dom.foot, st.summary, st.scope, checkedAt, error.message);
    } finally {
      if (mine === seq) {
        refreshing = false;
        if (again) { const next = again; again = false; refresh(next === "force" ? "force" : undefined); }
      }
    }
  }

  const visible = () => !disposed && root.isConnected && !root.hidden && !(root.parentNode && root.parentNode.hidden)
    && (typeof document.visibilityState !== "string" || document.visibilityState !== "hidden")
    && (typeof root.getClientRects !== "function" || root.getClientRects().length > 0);
  // `clideck changes --file`: only once the sections exist (goToFile finds nothing before the first reconcile) and
  // the view is on screen. A view in a background session or behind another tab has no layout, so a jump there
  // scrolls nothing and would be lost: it waits for the view to show (measure(), a returning window, the next
  // listing). The pinned tab never polls, so those are the only ways it is taken there.
  function takeJump() {
    if (!st.jump || !st.summary || !visible()) return;
    const path = st.jump; st.jump = "";
    nav.goToFile(path); nav.markActive();
  }
  // A pinned diff names object ids: it cannot change, so it is never polled.
  function schedule() {
    clearTimeout(timer);
    if (disposed || pinned) return;
    timer = setTimeout(() => { if (visible()) refresh(); schedule(); }, POLL_MS * Math.min(10, 1 + Math.floor(failures / 3)));
  }
  const onVisible = () => { if (!visible()) return; takeJump(); if (!pinned) refresh(); };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  const paintControls = () => {
    for (const [value, b] of dom.scopeButtons) { b.classList.toggle("on", value === st.scope); b.setAttribute("aria-pressed", String(value === st.scope)); }
    dom.scopeSelect.value = st.scope;
    dom.baseSelect.hidden = pinned || st.scope !== "branch";
    dom.scopeGroup.hidden = dom.scopeSelect.hidden = dom.repoButton.hidden = dom.refreshButton.hidden = pinned;
    if (pinned) dom.treeSelect.hidden = true;
    paintPin(dom, pinned && st.pinned);
    paintView();
    const mode = effectiveMode();
    dom.unifiedButton.classList.toggle("on", mode === "unified"); dom.splitButton.classList.toggle("on", mode === "split");
    dom.unifiedButton.setAttribute("aria-pressed", String(mode === "unified")); dom.splitButton.setAttribute("aria-pressed", String(mode === "split"));
    dom.modeGroup.hidden = st.narrow; dom.splitButton.disabled = st.narrow;
    dom.wrapButton.classList.toggle("on", effectiveWrap()); dom.wrapButton.setAttribute("aria-pressed", String(effectiveWrap()));
    root.classList.toggle("narrow", st.narrow);
  };
  function resetSections() {
    for (const section of [...sections.values()]) dropSection(section);
    st.summary = null; st.revision = ""; dom.rows.replaceChildren(); dom.totals.textContent = "Reading changes…"; dom.empty.hidden = true;
    dom.notice.hidden = true;
    st.collapsed.clear();   // folder state belongs to one repository and scope
    nav.reset();
  }
  function setScope(scope) {
    if (scope === st.scope) return;
    st.scope = scope; st.scopeByTree.set(st.wt, scope);
    resetSections(); paintControls(); refresh("force");
  }
  function applyMode() {
    const anchor = nav.captureAnchor();
    for (const section of sections.values()) if (section.controller) { section.controller.setMode(effectiveMode()); section.controller.setWrap(effectiveWrap()); }
    nav.restore(anchor);
  }
  const setMode = (mode) => { prefs.mode = mode; storageSet(MODE_KEY, mode); paintControls(); applyMode(); };

  dom.nextHunk.addEventListener("click", () => nav.goHunk(1));
  dom.prevHunk.addEventListener("click", () => nav.goHunk(-1));
  dom.nextFile.addEventListener("click", () => nav.goFile(1));
  dom.prevFile.addEventListener("click", () => nav.goFile(-1));
  dom.refreshButton.addEventListener("click", () => refresh("force"));
  for (const [value, b] of dom.scopeButtons) b.addEventListener("click", () => setScope(value));
  dom.scopeSelect.addEventListener("change", () => setScope(dom.scopeSelect.value));
  dom.unifiedButton.addEventListener("click", () => setMode("unified"));
  dom.splitButton.addEventListener("click", () => { if (!st.narrow) setMode("split"); });
  dom.wrapButton.addEventListener("click", () => {
    prefs.wrap = !effectiveWrap(); storageSet(WRAP_KEY, prefs.wrap ? "1" : "0"); paintControls();
    for (const section of sections.values()) if (section.controller) section.controller.setWrap(prefs.wrap);
  });
  dom.baseSelect.addEventListener("change", () => {
    st.base = dom.baseSelect.value; if (st.info) storageSet(baseKey(st.info.repoKey), st.base);
    resetSections(); refresh("force");
  });
  dom.treeSelect.addEventListener("change", async () => {
    st.wt = dom.treeSelect.value; resetSections();
    // A repository switch (restart) while this answer is on its way makes it stale: drop it.
    const mine = startSeq, repo = st.repo;
    const stale = () => disposed || mine !== startSeq || repo !== st.repo;
    let info;
    try { info = await call("info", { wt: st.wt }); } catch (error) { if (!stale()) renderFatal(dom, error, () => refresh(), chooser); return; }
    if (stale()) return;
    st.info = info;
    st.scope = st.scopeByTree.get(st.wt) || st.info.defaultScope; paintControls(); paintBranch(); refresh("force");
  });
  dom.filter.addEventListener("input", () => { st.filter = dom.filter.value; paintList(); });
  dom.listButton.addEventListener("click", () => setTree(false));
  dom.treeButton.addEventListener("click", () => setTree(true));
  const toggleDrawer = () => { const on = !list.classList.contains("open"); list.classList.toggle("open", on); scrim.classList.toggle("open", on); };
  dom.filesButton.addEventListener("click", toggleDrawer);
  scrim.addEventListener("click", toggleDrawer);

  // Also the moment a view comes on screen: the ResizeObserver fires when the root gets a layout size (its tab shown,
  // its session selected), which is when a waiting --file jump can scroll.
  function measure() {
    const width = root.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 1000);
    const narrow = width > 0 && width < NARROW;
    if (narrow !== st.narrow) {
      st.narrow = narrow; paintControls(); applyMode();
      if (!narrow) { list.classList.remove("open"); scrim.classList.remove("open"); }
    }
    takeJump();
  }
  let sizeObserver = null;
  if (typeof ResizeObserver === "function") { sizeObserver = new ResizeObserver(() => measure()); sizeObserver.observe(root); }
  if (typeof IntersectionObserver === "function") {
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) if (entry.isIntersecting) { const section = sections.get(entry.target.dataset.path); if (section && section.state === "idle") ensure(section); }
    }, { root: scroll, rootMargin: "800px 0px" });
  }

  // The repository the view looks at: `repo` rides on every request. A `bad_repo` answer (the engine restarted, or the
  // list went stale) refetches the list once and retries; a second one drops the pick and restarts on the session
  // folder, whichever request met it (a poll, a file, a worktree switch): a worktree id of the dropped repository
  // means nothing without it. Only the first such call sees `st.repo === mine`, so the restart happens once; the
  // caller's own error handling then finds its answer stale.
  async function call(route, params) {
    const mine = st.repo;
    const send = () => api(route, { sessionId, ...params, repo: mine });
    if (pinned) return send();   // its repository came with the request; there is no list to recover it from
    try { return await send(); }
    catch (error) {
      if (error.code !== "bad_repo" || !mine || st.repo !== mine) throw error;
      // Rescan from the picked repository itself (stored at pick time), not from whatever folder was browsed since:
      // that registers its id again however the list, the live folder or the scan limits have changed.
      try { await loadRepos({ fresh: true, from: st.pickPath || st.from, quiet: true }); } catch {}
      if (st.repo !== mine) throw error;
      try { return await send(); }
      catch (again) {
        if (again.code === "bad_repo" && st.repo === mine && !disposed) { dropPick(); restart(); }
        throw again;
      }
    }
  }
  // Only the user's own pick is stored: never the pinned tab's repository, nor one an agent opened.
  const persistPick = () => { if (pinned || st.agentPick) return; storageSet(repoPickKey(sessionId), st.repo || st.from ? JSON.stringify({ id: st.repo, from: st.from, path: st.pickPath }) : ""); };
  function dropPick() { st.repo = ""; st.from = ""; st.pickPath = ""; persistPick(); st.agentPick = false; paintRepo(); }
  function paintRepo() {
    const repo = st.info && st.info.repo;
    dom.repoText.textContent = repo ? repo.name : "Repository";
    paintBranch();
    picker.set({ current: st.repo || (repo && repo.id) || "", canReset: !!(st.repo || st.from) });
  }
  // The checked-out branch, from the latest listing (else the repository's info), on every poll: an agent can switch
  // branches on a clean tree. One worktree: a dim span in the repository button. Two or more: the selected worktree's
  // option names it, and the span stays hidden so the branch is never shown twice.
  function paintBranch() {
    const repo = st.info && st.info.repo;
    const branch = shortBranch((st.summary && st.summary.branch) || (st.info && st.info.branch) || "");
    const many = !!st.info && st.info.worktrees.length >= 2;
    if (dom.repoBranch.textContent !== branch) dom.repoBranch.textContent = branch;
    dom.repoBranch.hidden = pinned || many || !branch;
    const onBranch = !dom.repoBranch.hidden ? " on " + branch : "";
    dom.repoButton.title = repo ? "Repository: " + repo.path + (onBranch ? " ·" + onBranch : "") + " (change)" : "Choose a repository";
    dom.repoButton.setAttribute("aria-label", repo ? "Repository " + repo.name + (onBranch ? "," + onBranch : "") + ", change" : "Choose a repository");
    if (!many || pinned) return;
    const tree = st.info.worktrees.find((each) => each.id === st.wt);
    const option = [...dom.treeSelect.children].find((each) => each.value === st.wt);
    if (!tree || !option) return;
    const label = tree.name + (branch ? " · " + branch : "");
    if (option.textContent !== label) option.textContent = label;
  }

  async function loadRepos({ fresh = false, from = st.from, quiet = false } = {}) {
    // A quiet scan only re-registers ids on the server (bad_repo recovery); the list on screen stays as it is.
    if (quiet) return api("repos", { sessionId, from, fresh: fresh ? "1" : "" });
    const mine = ++reposSeq;
    picker.set({ loading: true, error: "" });
    try {
      const data = await api("repos", { sessionId, from, fresh: fresh ? "1" : "" });
      if (mine === reposSeq && !disposed) { st.repos = data; picker.set({ data, loading: false, error: "" }); paintRepo(); }
      return data;
    } catch (error) {
      if (mine === reposSeq && !disposed) picker.set({ loading: false, error: error.message || "" });
      throw error;
    }
  }

  function onOutside(event) {
    // "Browse…" opens the folder picker on top: a click inside that modal is not a click outside the list.
    if (document.body.classList.contains("cd-modal-open") || event.target?.closest?.(".fp-overlay")) return;
    if (!picker.el.contains(event.target) && !dom.repoButton.contains(event.target)) closePicker(false);
  }
  const sheet = () => [dom.bar, dom.list.parentNode, dom.foot];
  function closePicker(restoreFocus = true) {
    if (!pickerOpen) return;
    pickerOpen = false; picker.el.hidden = true; picker.el.classList.remove("pop");
    picker.el.removeAttribute("role"); picker.el.removeAttribute("aria-modal");
    dom.repoButton.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    for (const node of sheet()) if (node) node.inert = false;
    // Opened from the "not a repository" message: the list goes back into it, or the message offers nothing to choose.
    if (!st.info && !dom.empty.hidden && chooserHost && chooserHost.isConnected) hostInline(chooserHost);
    if (restoreFocus && dom.repoButton.isConnected) dom.repoButton.focus();
  }
  function openPicker() {
    picker.inline(false); picker.clearFilter(); picker.el.classList.add("pop");
    if (picker.el.parentNode !== root) root.append(picker.el);
    picker.el.hidden = false; pickerOpen = true;
    dom.repoButton.setAttribute("aria-expanded", "true");
    if (st.narrow) {
      picker.el.setAttribute("role", "dialog"); picker.el.setAttribute("aria-modal", "true"); picker.el.setAttribute("aria-label", "Repositories");
      for (const node of sheet()) if (node) node.inert = true;
    } else picker.el.style.top = (dom.bar.offsetHeight || 48) + "px";
    document.addEventListener("pointerdown", onOutside, true);
    loadRepos().catch(() => {});
    picker.focus();
  }
  // The "not a repository" message hosts the same list.
  function hostInline(container) {
    picker.inline(true); picker.el.classList.remove("pop"); picker.el.hidden = false; picker.el.style.top = "";
    container.append(picker.el);
  }
  function chooser(container) {
    closePicker(false);
    chooserHost = container; hostInline(container);
    paintRepo();
    loadRepos().catch(() => {});
  }
  async function choose(repo) {
    const id = repo ? repo.id : "";
    closePicker();
    if (id && id === st.repo && st.info) return;
    if (!repo) st.from = "";
    st.agentPick = false;   // the user chose: from here on it is theirs and is remembered
    st.repo = id; st.pickPath = repo ? repo.path : ""; persistPick();
    await restart();
  }
  async function browse() {
    const { openFolderPicker } = await import("./ui/folder-picker.js");
    openFolderPicker(st.from || (st.info && st.info.root) || "", (path) => {
      if (disposed) return;   // the tab closed while the folder picker was open
      st.from = path; persistPick(); loadRepos({ fresh: true }).catch(() => {});
    });
  }
  const picker = createRepoPicker({
    onPick: (repo) => choose(repo), onReset: () => choose(null), onRescan: () => loadRepos({ fresh: true }).catch(() => {}),
    onBrowse: () => { browse().catch(() => {}); }, onClose: () => closePicker(),
  });
  picker.inline(false);
  dom.repoButton.addEventListener("click", () => { if (pickerOpen) closePicker(); else openPicker(); });

  // Drops everything of the repository shown and starts again with `st.repo`.
  function restart() {
    seq++; refreshing = false; again = false; failures = 0; inflight = "";
    st.wt = ""; st.base = ""; st.info = null; st.scope = null; st.scopeByTree = new Map();
    resetSections(); dom.foot.textContent = ""; dom.foot.className = "chg-foot";
    paintRepo(); paintControls();
    return start(false);
  }

  async function start(restoring) {
    const mine = ++startSeq, picked = st.repo;
    if (pinned && !st.pinned) { renderFatal(dom, { message: "Nothing is pinned here. Run clideck changes --commit <rev> or --range <a>..<b>." }, () => start(false), null); return; }
    let info;
    try { info = await call("info", {}); }
    catch (error) {
      if (disposed || mine !== startSeq) return;
      // A remembered pick that is gone: fall back to the session's own folder instead of a dead end.
      if (!pinned && restoring && picked && (error.code === "bad_repo" || error.code === "not_a_repo")) { dropPick(); return start(false); }
      st.info = null; paintRepo();
      renderFatal(dom, error, () => { dom.empty.hidden = true; start(false); }, pinned ? null : chooser, { pinned });
      return;
    }
    if (disposed || mine !== startSeq) return;
    st.info = info;
    // An agent's scope and base apply once, to this start; the base only if it is one of this repository's branches.
    const asked = st.request; st.request = null;
    st.wt = st.info.selected;
    st.scope = pinned ? "pinned" : (asked && asked.scope) || st.info.defaultScope;
    st.scopeByTree.set(st.wt, st.scope);
    dom.empty.hidden = true;
    dom.treeSelect.hidden = st.info.worktrees.length < 2;
    dom.treeSelect.replaceChildren(...st.info.worktrees.map((tree) => {
      const o = t("option", "", tree.name + (tree.branch ? " · " + tree.branch : tree.detached ? " · detached" : ""));
      o.value = tree.id; return o;
    }));
    dom.treeSelect.value = st.info.selected;
    const auto = t("option", "", "Auto base"); auto.value = "";
    dom.baseSelect.replaceChildren(auto, ...st.info.bases.map((name) => { const o = t("option", "", name); o.value = name; return o; }));
    const remembered = storageGet(baseKey(st.info.repoKey)) || "";
    const wanted = asked && asked.base ? asked.base : remembered;
    st.base = !pinned && st.info.bases.includes(wanted) ? wanted : "";
    dom.baseSelect.value = st.base;
    measure(); paintControls(); paintRepo();
    await refresh("force"); schedule();
  }

  // A `clideck changes` request for this tab. Live: the repository it names (not stored as the user's pick), its scope
  // and base for the next start. Pinned: the commit or range. Either way the view starts again from there; the other
  // tab (live or pinned) is a different view and is not touched.
  function adopt(request) {
    st.jump = request.file || "";
    st.repo = request.repo; st.from = ""; st.pickPath = request.repoPath || "";
    if (pinned) st.pinned = { from: request.from, to: request.to, label: request.label, repoName: request.repoName, mergeFirstParent: request.mergeFirstParent };
    else { st.agentPick = true; st.request = { scope: request.scope || "", base: request.base || "" }; }
  }
  function apply(request) {
    if (disposed || !request) return;
    closePicker(false);
    adopt(request);
    restart();
  }

  const waiting = pending.get(key);
  if (waiting) { pending.delete(key); adopt(waiting); }
  mounted.set(key, root);
  paintView();
  start(true);
  paintControls();

  if (focus && typeof requestAnimationFrame === "function") {
    let frames = 0;
    const take = () => {
      if (disposed || ++frames > 30) return;
      if (!root.isConnected || (typeof root.getClientRects === "function" && root.getClientRects().length === 0)) return requestAnimationFrame(take);
      const active = document.activeElement;
      if (!active || active === document.body || !root.contains(active)) root.focus({ preventScroll: true });
    };
    requestAnimationFrame(take);
  }

  root._dispose = () => {
    disposed = true; clearTimeout(timer);
    if (mounted.get(key) === root) mounted.delete(key);
    document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible);
    document.removeEventListener("pointerdown", onOutside, true);
    if (io) io.disconnect(); nav.dispose(); if (sizeObserver) sizeObserver.disconnect();
    for (const section of sections.values()) destroyBody(section);
  };
  root._changes = { sections, refresh: () => refresh("force"), state: st, goHunk: nav.goHunk, goFile: nav.goFile, goToFile: nav.goToFile, hunkTops: nav.hunkTops, apply, kind };
  return root;
}

// The live tab ("Changes", restored after a reload) and the pinned one (no restorer: a reload does not bring it back).
// `focus: false` (an agent's open) builds the view without taking the keyboard from the terminal.
// A tab closed before its view was built takes its waiting request with it (beforeClose), so a later open of a new
// tab starts from the user's own pick, not from an agent's request the user dismissed.
const open = (sessionId, options = {}, kind = "live") => {
  const session = store.sessions.get(sessionId);
  if (!session) return false;
  const focus = !options.background && options.focus !== false;
  const key = sessionId + ":" + kind;
  const beforeClose = () => { pending.delete(key); return true; };
  const definition = kind === "pinned"
    ? { id: PINNED_ID, title: "Pinned changes", beforeClose, build: () => buildChanges(session, { focus, pinned: true }) }
    : { id: "changes", title: "Changes", beforeClose, build: () => buildChanges(session, { focus }) };
  return openWorkspaceTab("$core", definition, { sessionId, ...options });
};

// changes.open from the engine: hand the request to the tab's view (now, or when it is built), then show the tab,
// beside the terminal if it is new and the agent asked for --split, without moving keyboard focus.
function onChangesOpen(ev) {
  const request = cleanRequest(ev && ev.request);
  const sessionId = ev && typeof ev.sessionId === "string" ? ev.sessionId : "";
  if (!request || !store.sessions.has(sessionId)) return;
  const kind = request.mode === "pinned" ? "pinned" : "live", key = sessionId + ":" + kind;
  const root = mounted.get(key);
  if (root && root._changes) root._changes.apply(request);
  else pending.set(key, request);
  open(sessionId, { focus: false, ...(request.split && { split: true }) }, kind);
}

function buildDiffKind(item, report) {
  const host = t("div", "cd-render chg-diffkind"); host.append(t("div", "cd-loading", "Loading…"));
  fetch(item.url).then((r) => { if (r.ok === false) throw new Error("HTTP " + r.status); return r.text(); }).then((text) => {
    const files = parsePatch(text);
    if (!files.length) { host.replaceChildren(renderDiff(text)); return; }
    const additions = files.reduce((n, f) => n + f.additions, 0), deletions = files.reduce((n, f) => n + f.deletions, 0);
    const summary = t("div", "chg-totals chg-diff-summary");
    summary.append(t("b", "", String(files.length)), document.createTextNode(files.length === 1 ? " file " : " files "), counts(additions, deletions));
    const wrap = t("div", "chg-sections");
    for (const file of files) {
      const meta = {
        path: file.name || "(patch)", oldPath: file.status === "R" || file.status === "C" ? file.oldPath : "",
        status: file.status, additions: file.additions, deletions: file.deletions,
        mode: file.oldMode && file.newMode && file.oldMode !== file.newMode ? [file.oldMode, file.newMode] : undefined,
      };
      const card = fileCard(meta, { open: true });
      if (file.binary) card.body.append(noteCard("Binary file", ["No text diff is shown for binary files."]));
      else if (!file.hunks.length) {
        const label = file.status === "R" ? "Renamed" + (file.similarity ? " (" + file.similarity + "% similar)" : "")
          : file.status === "D" ? "Deleted" : file.status === "A" ? "Added (empty)" : "No content change";
        card.body.append(noteCard(label, file.oldMode && file.newMode ? ["Mode " + file.oldMode + " → " + file.newMode] : []));
      } else card.body.append(buildPatchBody(file));
      wrap.append(card.el);
      if (file.hunks.length) file.paint = true;
    }
    host.replaceChildren(summary, wrap);
    mergeBundle.load().then((b) => Promise.all(files.filter((f) => f.paint && b.highlightSnippets).map((f) => paintPatchTokens(f, b.highlightSnippets)))).catch(() => {});
  }).catch((error) => {
    const box = t("div", "cd-error"); box.setAttribute("role", "alert"); box.textContent = "Couldn’t load this content" + (error && error.message ? " — " + error.message : ".");
    host.replaceChildren(box); report("Couldn’t load this diff preview" + (error && error.message ? ": " + error.message : "."));
  });
  return host;
}

export function initChangesView() {
  setActionFilter((action, placement) => !(placement === "terminal.header" && action.pluginId === "git-diff" && action.id === "open"));
  registerAction("fork-changes", { id: "open", label: "Git changes", icon: "⑂", description: "See what has changed in this session’s folder.", placements: ["terminal.header"] },
    async (kind, id, context) => {
      if (kind !== "run-action") return;
      const sessionId = context && context.session && context.session.id;
      // The user's own open: an agent's request still waiting for this tab is not theirs, and is dropped.
      if (typeof sessionId === "string") pending.delete(sessionId + ":live");
      open(sessionId);
    });
  registerRestorer("workspace:$core/changes", (sessionId) => { open(sessionId, { background: true }); });
  store.on("changes:open", onChangesOpen);
  store.on("session:remove", (id) => { for (const kind of ["live", "pinned"]) pending.delete(id + ":" + kind); });
  const original = viewerFor("diff");
  if (original && typeof original.build === "function") registerCoreViewer({ kind: "diff", icon: original.icon, build: (item, report) => buildDiffKind(item, report) });
}
export { buildChanges, buildDiffKind };
