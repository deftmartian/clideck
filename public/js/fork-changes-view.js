// Fork: the read-only Changes view. A per-session workspace tab (opened from the terminal header, replacing the Git
// Changes plugin's button) listing every changed file with its status, +/- counts and staged / unstaged / untracked
// marks, and a highlighted diff per file (unified or side by side) drawn by @codemirror/merge from a lazily loaded bundle
// (tools/code-merge-entry.js -> /vendor/code/merge.js). The server half is src/fork/changes.js; the browser names only
// the session, a worktree id and a path from the server's own list (see that file for the confinement rules).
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
import { createChangesDom, noteBar, cardFor, renderFileList, renderEmptyState, renderNotices, renderFooter, renderFatal } from "./changes/chrome.js";
import { createNavigation } from "./changes/navigation.js";

const POLL_MS = 3000;
const NARROW = 760;
const MODE_KEY = "clideck.changesMode", WRAP_KEY = "clideck.changesWrap";
const baseKey = (repo) => "clideck.changesBase." + repo;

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

function buildChanges(session, { focus = false } = {}) {
  const sessionId = session.id;
  const dom = createChangesDom();
  const { root, scroll, sectionsEl, list, scrim } = dom;

  const prefs = {
    mode: storageGet(MODE_KEY) === "split" ? "split" : "unified",
    wrap: storageGet(WRAP_KEY) === null ? null : storageGet(WRAP_KEY) === "1",
  };
  const st = { info: null, wt: "", scope: null, base: "", summary: null, revision: "", scopeByTree: new Map(), narrow: false, filter: "" };
  const sections = new Map();
  let disposed = false, timer = null, refreshing = false, again = false, failures = 0, seq = 0, io = null, checkedAt = null, inflight = "";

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
    try { data = await api("file", { sessionId, wt: st.wt, scope: st.scope, base: st.base, path: section.meta.path, ...(force ? { format: force } : {}) }); }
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
  });

  function reconcile(summary) {
    const anchor = nav.captureAnchor();
    st.summary = summary; st.revision = summary.revision;
    const keep = new Set(summary.files.map((f) => f.path));
    for (const section of [...sections.values()]) if (!keep.has(section.meta.path)) dropSection(section);
    summary.files.forEach((meta, index) => {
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

  async function refresh(manual) {
    if (disposed || !st.info) return;
    const key = [st.wt, st.scope, st.base].join("\0");
    if (refreshing && key === inflight) { if (manual === "force") again = "force"; else if (!again) again = true; return; }
    refreshing = true; inflight = key;
    const mine = ++seq;
    try {
      const summary = await api("summary", { sessionId, wt: st.wt, scope: st.scope, base: st.base });
      if (disposed || mine !== seq) return;
      checkedAt = Date.now(); failures = 0;
      if (summary.revision !== st.revision || manual === "force") reconcile(summary);
      renderFooter(dom.foot, st.summary, st.scope, checkedAt, "");
    } catch (error) {
      if (disposed || mine !== seq) return;
      failures++;
      if (!st.summary) renderFatal(dom, error, () => refresh());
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
  function schedule() {
    clearTimeout(timer);
    if (disposed) return;
    timer = setTimeout(() => { if (visible()) refresh(); schedule(); }, POLL_MS * Math.min(10, 1 + Math.floor(failures / 3)));
  }
  const onVisible = () => { if (visible()) refresh(); };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  const paintControls = () => {
    for (const [value, b] of dom.scopeButtons) { b.classList.toggle("on", value === st.scope); b.setAttribute("aria-pressed", String(value === st.scope)); }
    dom.scopeSelect.value = st.scope;
    dom.baseSelect.hidden = st.scope !== "branch";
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
    try { st.info = await api("info", { sessionId, wt: st.wt }); } catch (error) { renderFatal(dom, error, () => refresh()); return; }
    st.scope = st.scopeByTree.get(st.wt) || st.info.defaultScope; paintControls(); refresh("force");
  });
  dom.filter.addEventListener("input", () => { st.filter = dom.filter.value; paintList(); });
  const toggleDrawer = () => { const on = !list.classList.contains("open"); list.classList.toggle("open", on); scrim.classList.toggle("open", on); };
  dom.filesButton.addEventListener("click", toggleDrawer);
  scrim.addEventListener("click", toggleDrawer);

  function measure() {
    const width = root.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 1000);
    const narrow = width > 0 && width < NARROW;
    if (narrow === st.narrow) return;
    st.narrow = narrow; paintControls(); applyMode();
    if (!narrow) { list.classList.remove("open"); scrim.classList.remove("open"); }
  }
  let sizeObserver = null;
  if (typeof ResizeObserver === "function") { sizeObserver = new ResizeObserver(() => measure()); sizeObserver.observe(root); }
  if (typeof IntersectionObserver === "function") {
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) if (entry.isIntersecting) { const section = sections.get(entry.target.dataset.path); if (section && section.state === "idle") ensure(section); }
    }, { root: scroll, rootMargin: "800px 0px" });
  }

  (async () => {
    try { st.info = await api("info", { sessionId }); }
    catch (error) { if (!disposed) renderFatal(dom, error, () => refresh()); return; }
    if (disposed) return;
    st.wt = st.info.selected; st.scope = st.info.defaultScope; st.scopeByTree.set(st.wt, st.scope);
    dom.treeSelect.hidden = st.info.worktrees.length < 2;
    dom.treeSelect.replaceChildren(...st.info.worktrees.map((tree) => {
      const o = t("option", "", tree.name + (tree.branch ? " · " + tree.branch : tree.detached ? " · detached" : ""));
      o.value = tree.id; return o;
    }));
    dom.treeSelect.value = st.info.selected;
    const auto = t("option", "", "Auto base"); auto.value = "";
    dom.baseSelect.replaceChildren(auto, ...st.info.bases.map((name) => { const o = t("option", "", name); o.value = name; return o; }));
    const remembered = storageGet(baseKey(st.info.repoKey)) || "";
    st.base = st.info.bases.includes(remembered) ? remembered : "";
    dom.baseSelect.value = st.base;
    measure(); paintControls();
    await refresh("force"); schedule();
  })();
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
    document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible);
    if (io) io.disconnect(); nav.dispose(); if (sizeObserver) sizeObserver.disconnect();
    for (const section of sections.values()) destroyBody(section);
  };
  root._changes = { sections, refresh: () => refresh("force"), state: st, goHunk: nav.goHunk, goFile: nav.goFile, hunkTops: nav.hunkTops };
  return root;
}

const open = (sessionId, options = {}) => {
  const session = store.sessions.get(sessionId);
  if (!session) return false;
  return openWorkspaceTab("$core", { id: "changes", title: "Changes", build: () => buildChanges(session, { focus: !options.background }) }, { sessionId, ...options });
};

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
    async (kind, id, context) => { if (kind === "run-action") open(context && context.session && context.session.id); });
  registerRestorer("workspace:$core/changes", (sessionId) => { open(sessionId, { background: true }); });
  const original = viewerFor("diff");
  if (original && typeof original.build === "function") registerCoreViewer({ kind: "diff", icon: original.icon, build: (item, report) => buildDiffKind(item, report) });
}
export { buildChanges, buildDiffKind };
