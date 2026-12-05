// Fork: the read-only Changes view. A per-session workspace tab (opened from the terminal header, replacing the Git
// Changes plugin's button) listing every changed file with its status, +/- counts and staged / unstaged / untracked
// marks, and a highlighted diff per file (unified or side by side) drawn by @codemirror/merge from a lazily loaded bundle
// (tools/code-merge-entry.js -> /vendor/code/merge.js). The server half is src/fork/changes.js; the browser names only
// the session, a worktree id and a path from the server's own list (see that file for the confinement rules).
//
// Also routes `clideck show --kind diff` through the same file sections (initChangesView registers the viewer).
// Nothing here is global: keys work only while focus is inside the view, and nothing is registered on window.
import { h } from "./util.js";
import { store } from "./store.js";
import { openWorkspaceTab } from "./ui/content-dock.js";
import { registerRestorer } from "./fork-groups.js";
import { registerAction, setActionFilter } from "./ui/action-registry.js";
import { registerCoreViewer, viewerFor } from "./ui/viewer-registry.js";
import { renderDiff } from "./ui/content-renderers.js";
import { t, parsePatch, buildPatchBody, paintPatchTokens, fileCard, noteCard, counts, countOptions, bytesLabel, badge } from "./fork-diff-ui.js";

const POLL_MS = 3000;
const SCOPES = [["uncommitted", "Uncommitted"], ["staged", "Staged"], ["unstaged", "Unstaged"], ["branch", "Branch vs base"]];
const NARROW = 760;
const EMPTY = { uncommitted: "No uncommitted changes.", staged: "Nothing is staged.", unstaged: "No unstaged changes.", branch: "This branch has no changes against its base." };

let loader = () => import(new URL("/vendor/code/merge.js", document.baseURI).href);
let loading = null;
// Test seam: the fake DOM cannot run CodeMirror, so tests inject a stand-in (or a failing loader).
export function __setMergeBundleLoader(fn) { loader = fn; loading = null; }
function loadBundle() {
  if (!loading) loading = Promise.resolve().then(() => loader()).catch((error) => { loading = null; throw error; });
  return loading;
}

const store_ = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch {} },
};
const MODE_KEY = "clideck.changesMode", WRAP_KEY = "clideck.changesWrap", baseKey = (repo) => "clideck.changesBase." + repo;

// A view opens up to a dozen files at once, and the server answers `busy` past six concurrent requests (two windows,
// or a phone beside a desktop, can reach that too): file requests wait their turn here, and a busy answer is retried.
const MAX_FILE_REQUESTS = 3, BUSY_RETRIES = 6;
let fileSlots = 0; const fileQueue = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function slot(task) {
  if (fileSlots >= MAX_FILE_REQUESTS) await new Promise((resolve) => fileQueue.push(resolve));
  fileSlots++;
  try { return await task(); } finally { fileSlots--; const next = fileQueue.shift(); if (next) next(); }
}
async function api(route, params) {
  for (let attempt = 0; ; attempt++) {
    try { return await (route === "file" ? slot(() => once(route, params)) : once(route, params)); }
    catch (error) { if (!error.retry || attempt >= BUSY_RETRIES) throw error; await sleep(250 * (attempt + 1)); }
  }
}
async function once(route, params) {
  const url = "/api/changes/" + route + "?" + new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ""))).toString();
  const response = await fetch(url, { cache: "no-store" });
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.ok === false || !data || data.ok === false) {
    const error = new Error((data && data.message) || "HTTP " + response.status);
    error.code = data && data.error; error.retry = !!(data && data.retry) || response.status === 503; throw error;
  }
  return data;
}

const ICONS = {
  up: '<path d="M6 15l6-6 6 6"/>', down: '<path d="M6 9l6 6 6-6"/>',
  prevFile: '<path d="M7 5h10"/><path d="M6 15l6-6 6 6"/>', nextFile: '<path d="M7 19h10"/><path d="M6 9l6 6 6-6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>', wrap: '<path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M14 15l-2 3 2 3"/><path d="M3 18h5"/>',
  files: '<path d="M4 6h16M4 12h16M4 18h10"/>',
};
const icon = (name) => '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
const button = (cls, label, inner) => { const b = h("button", "chg-btn " + cls, inner); b.type = "button"; b.title = label; b.setAttribute("aria-label", label); return b; };

function buildChanges(session, { focus = false } = {}) {
  const sessionId = session.id;
  const root = t("section", "chg-root"); root.setAttribute("aria-label", "Changes"); root.tabIndex = -1;
  // toolbar
  const bar = t("div", "chg-bar");
  const filesButton = button("chg-files-btn", "Show the file list", icon("files"));
  const filesText = t("span", "chg-btn-text", "Files"); filesButton.append(filesText);
  const treeSelect = t("select", "chg-select chg-wt"); treeSelect.setAttribute("aria-label", "Worktree"); treeSelect.hidden = true;
  const scopeGroup = t("div", "chg-seg"); scopeGroup.setAttribute("role", "group"); scopeGroup.setAttribute("aria-label", "Scope");
  const scopeButtons = new Map();
  for (const [value, label] of SCOPES) { const b = t("button", "chg-seg-btn", label); b.type = "button"; b.dataset.scope = value; scopeButtons.set(value, b); scopeGroup.append(b); }
  // on a phone the four scope buttons would need a row of their own: a select carries the same choice in one control
  const scopeSelect = t("select", "chg-select chg-scope-select"); scopeSelect.setAttribute("aria-label", "Scope");
  for (const [value, label] of SCOPES) { const o = t("option", "", label); o.value = value; scopeSelect.append(o); }
  const baseSelect = t("select", "chg-select chg-base"); baseSelect.setAttribute("aria-label", "Base branch"); baseSelect.hidden = true;
  const spacer = t("span", "chg-spacer");
  const modeGroup = t("div", "chg-seg chg-mode-seg"); modeGroup.setAttribute("role", "group"); modeGroup.setAttribute("aria-label", "Layout");
  const unifiedButton = t("button", "chg-seg-btn", "Unified"), splitButton = t("button", "chg-seg-btn", "Split");
  for (const b of [unifiedButton, splitButton]) b.type = "button";
  unifiedButton.dataset.mode = "unified"; splitButton.dataset.mode = "split"; modeGroup.append(unifiedButton, splitButton);
  const wrapButton = button("chg-wrap", "Line wrap", icon("wrap"));
  const prevHunk = button("chg-prev-hunk", "Previous change ([)", icon("up")), nextHunk = button("chg-next-hunk", "Next change (])", icon("down"));
  const prevFile = button("chg-prev-file", "Previous file (Alt+Up)", icon("prevFile")), nextFile = button("chg-next-file", "Next file (Alt+Down)", icon("nextFile"));
  const refreshButton = button("chg-refresh", "Refresh", icon("refresh"));
  const navGroup = t("div", "chg-nav"); navGroup.append(prevHunk, nextHunk, prevFile, nextFile);
  bar.append(filesButton, treeSelect, scopeGroup, scopeSelect, baseSelect, spacer, modeGroup, wrapButton, navGroup, refreshButton);
  // body
  const main = t("div", "chg-main");
  const list = t("aside", "chg-list"); list.setAttribute("aria-label", "Changed files");
  const listHead = t("div", "chg-list-head");
  const totals = t("div", "chg-totals", "Reading changes…");
  const filter = t("input", "chg-filter"); filter.type = "search"; filter.placeholder = "Filter files"; filter.setAttribute("aria-label", "Filter files"); filter.spellcheck = false;
  listHead.append(totals, filter);
  const rows = t("div", "chg-rows"); rows.setAttribute("role", "list");
  list.append(listHead, rows);
  const scrim = t("div", "chg-scrim");
  const scroll = t("div", "chg-scroll");
  const notice = t("div", "chg-notice"); notice.hidden = true;
  const sectionsEl = t("div", "chg-sections");
  const empty = t("div", "chg-empty"); empty.hidden = true;
  scroll.append(notice, sectionsEl, empty);
  main.append(list, scrim, scroll);
  const foot = t("div", "chg-foot"); foot.setAttribute("role", "status");
  root.append(bar, main, foot);

  // state
  const prefs = { mode: store_.get(MODE_KEY) === "split" ? "split" : "unified", wrap: store_.get(WRAP_KEY) === null ? null : store_.get(WRAP_KEY) === "1" };   // null: never chosen, so wrap on a phone and not elsewhere
  const st = { info: null, wt: "", scope: null, base: "", summary: null, revision: "", scopeByTree: new Map(), narrow: false, filter: "" };
  const sections = new Map();     // path -> section
  let disposed = false, timer = null, refreshing = false, again = false, failures = 0, seq = 0, lastAnchor = null, io = null, ro = null, checkedAt = null, activePath = "";

  const bundleCache = { value: null };
  const bundle = () => loadBundle().then((b) => { bundleCache.value = b; return b; });
  const effectiveMode = () => (st.narrow ? "unified" : prefs.mode);
  const effectiveWrap = () => (prefs.wrap === null ? st.narrow : prefs.wrap);

  // ── place keeping: the scroll position follows the file the reader was looking at, however content above it grows
  const scrollTop = () => scroll.getBoundingClientRect().top;
  const anchorNow = () => {
    const top = scrollTop();
    for (const section of ordered()) {
      const r = section.card.el.getBoundingClientRect();
      if (r.bottom > top + 1) return { el: section.card.el, offset: r.top - top, at: scroll.scrollTop };
    }
    return null;
  };
  const restore = (anchor) => {
    if (!anchor || !anchor.el.isConnected || scroll.scrollTop === 0 && anchor.offset >= 0) return;
    // A reader who has scrolled since the anchor was taken (a jump, a drag) owns the position: restoring the old anchor would undo it.
    if (Math.abs(scroll.scrollTop - anchor.at) > 1) return;
    const delta = anchor.el.getBoundingClientRect().top - scrollTop() - anchor.offset;
    if (Math.abs(delta) > 0.5) { scroll.scrollTop += delta; anchor.at = scroll.scrollTop; }
  };
  const ordered = () => [...sectionsEl.children].map((el) => sections.get(el.dataset.path)).filter(Boolean);
  let scrollQueued = false;
  scroll.addEventListener("scroll", () => {
    if (scrollQueued) return; scrollQueued = true;
    const run = () => { scrollQueued = false; if (disposed) return; lastAnchor = anchorNow(); markActive(); };
    typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : run();
  });
  if (typeof ResizeObserver === "function") { ro = new ResizeObserver(() => { restore(lastAnchor); }); ro.observe(sectionsEl); }

  // ── sections
  const placeholderHeight = (meta) => Math.min(560, 70 + (meta.additions + meta.deletions) * 19);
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
  function destroyBody(section) {
    if (section.controller) { try { section.controller.destroy(); } catch {} section.controller = null; }
    section.patch = null; section.hostEl = null;
  }
  const dropSection = (section) => { if (io) io.unobserve(section.card.el); destroyBody(section); section.seq++; section.card.el.remove(); sections.delete(section.meta.path); };

  const cardBody = (section, node) => { section.card.body.replaceChildren(node); section.card.body.style.minHeight = ""; };
  function fail(section, error) {
    section.state = "error";
    const box = noteCard("Couldn’t load this file", [error && error.message ? error.message : "Try again."]);
    const retry = t("button", "chg-btn chg-retry", "Retry"); retry.type = "button"; retry.addEventListener("click", () => { section.state = "idle"; ensure(section); });
    box.append(retry); cardBody(section, box);
  }
  const fileParams = (section, extra = {}) => ({ sessionId, wt: st.wt, scope: st.scope, base: st.base, path: section.meta.path, ...extra });

  async function ensure(section) {
    if (disposed || section.state === "loading" || section.state === "ready" || !section.card.isOpen()) return;
    section.state = "loading";
    if (!section.card.body.firstChild) { section.card.body.append(t("div", "chg-loading", "Loading…")); section.card.body.style.minHeight = placeholderHeight(section.meta) + "px"; }
    await load(section, false);
  }

  async function load(section, isRefresh, force = "") {
    const id = ++section.seq;
    let data;
    try { data = await api("file", fileParams(section, force ? { format: force } : {})); }
    catch (error) { if (id === section.seq && !disposed) fail(section, error); return; }
    if (id !== section.seq || disposed) return;
    try { await show(section, data, isRefresh, id); }
    catch (error) { if (id === section.seq && !disposed) fail(section, error); }
  }

  async function show(section, data, isRefresh, id) {
    const changed = isRefresh && section.loadedSig && section.loadedSig !== data.sig;
    const text = data.kind === "text";
    if (text) {
      let b = null;
      try { b = await bundle(); } catch {}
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
          controller = await b.openDiff({ parent: host, name: data.path, oldText, newText, mode: effectiveMode(), wrap: effectiveWrap(), onHeight: () => restore(lastAnchor) });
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
      wrap.append(t("div", "chg-fallback", "Patch view \u00b7 too large or too wide for the highlighted diff"));
      wrap.append(body); cardBody(section, wrap); section.patch = { body };
      bundle().then((b) => { if (id === section.seq && !disposed && b.highlightSnippets) return paintPatchTokens({ ...parsed, name: data.path }, b.highlightSnippets); }).catch(() => {});
    } else {
      destroyBody(section); cardBody(section, cardFor(data));
    }
    section.state = "ready"; section.loadedSig = data.sig;
    if (changed) { section.card.updated.hidden = false; clearTimeout(section.pillTimer); section.pillTimer = setTimeout(() => { section.card.updated.hidden = true; }, 10000); }
    // The file is newer than the summary: ask for a fresh summary and let reconcile decide what to reload. (Reloading the
    // file here would loop whenever the summary lags or fails: every reload returns the same newer signature.)
    if (section.meta.sig && data.sig && section.meta.sig !== data.sig && !disposed) refresh();
    lastAnchor = lastAnchor || anchorNow();
    markActive();
  }

  function noteBar(data) {
    const parts = [];
    if (data.eol && data.eol.old !== data.eol.new && data.eol.old !== "none" && data.eol.new !== "none") parts.push("Line endings " + data.eol.old.toUpperCase() + " → " + data.eol.new.toUpperCase() + " (compared as LF)");
    if (data.lossy) parts.push("Not valid UTF-8: shown with replacement characters");
    if (data.flags && data.flags.conflict) parts.unshift("Merge conflict: the conflict markers below are part of the file");
    if (!parts.length) return null;
    return t("div", "chg-fallback", parts.join(" · "));
  }

  function cardFor(data) {
    const sizes = data.sizes || {};
    const sizeLine = (sizes.old != null || sizes.new != null) ? [(sizes.old != null ? bytesLabel(sizes.old) : "–") + " → " + (sizes.new != null ? bytesLabel(sizes.new) : "–")] : [];
    if (data.kind === "binary") return noteCard("Binary file", [...sizeLine, "No text diff is shown for binary files."]);
    if (data.kind === "submodule") return noteCard("Submodule", [data.oldOid ? "was " + data.oldOid.slice(0, 10) : "new submodule", data.newOid ? "now " + data.newOid.slice(0, 10) : "the checked-out commit changed"]);
    if (data.kind === "identical") {
      const lines = [];
      if (data.status === "R") lines.push("Renamed from " + data.oldPath + (data.score ? " (" + data.score + "% similar)" : ""));
      if (data.mode) lines.push("Mode " + data.mode[0] + " → " + data.mode[1]);
      if (data.eol && data.eol.old !== data.eol.new) lines.push("Line endings " + data.eol.old.toUpperCase() + " → " + data.eol.new.toUpperCase());
      return noteCard(lines.length ? "No content change" : "Unchanged content", lines);
    }
    if (data.reason === "large") return noteCard("Too large to display", [...sizeLine, "The file list and counts above come from git; the contents are withheld."]);
    if (data.reason === "empty") return noteCard("Empty file", [data.note || "This file is empty."]);
    if (data.reason === "conflict") return noteCard("Merge conflict", [data.note || "This file has an unresolved merge conflict."]);
    if (data.reason === "special") return noteCard("Not a regular file", [data.note || ""].filter(Boolean));
    return noteCard("Can’t show this file", [data.note || "It could not be read."]);
  }

  // ── list
  function paintList() {
    const summary = st.summary;
    rows.replaceChildren();
    const q = st.filter.trim().toLowerCase();
    if (!summary) return;
    for (const meta of summary.files) {
      if (q && !(meta.path.toLowerCase().includes(q) || (meta.oldPath || "").toLowerCase().includes(q))) continue;
      const row = t("button", "chg-row" + (meta.path === activePath ? " on" : "")); row.type = "button"; row.setAttribute("role", "listitem"); row.dataset.path = meta.path;
      row.title = meta.path;
      row.append(statusBadge(meta.status), nameOnly(meta), marksShort(meta), counts(meta.additions, meta.deletions, countOptions(meta)));
      row.addEventListener("click", () => { goToFile(meta.path); list.classList.remove("open"); scrim.classList.remove("open"); });
      rows.append(row);
    }
    totals.textContent = "";
    const total = summary.totals;
    totals.append(t("b", "", String(total.files)), document.createTextNode(total.files === 1 ? " file " : " files "), counts(total.additions, total.deletions));
    filesText.textContent = "Files " + total.files;
  }
  const statusBadge = (status) => badge(status);
  function nameOnly(meta) {
    const wrap = t("span", "chg-name"); wrap.title = meta.path + (meta.oldPath ? "  \u2190 " + meta.oldPath : "");
    const slash = meta.path.lastIndexOf("/");
    // One line, directory first and dimmed, so the list (sorted by full path) reads in the order it is sorted in.
    if (slash >= 0) wrap.append(t("span", "chg-dir", meta.path.slice(0, slash + 1)));
    wrap.append(t("b", "", meta.path.slice(slash + 1)));
    if (meta.oldPath) wrap.append(t("span", "chg-dir", "← " + meta.oldPath));
    return wrap;
  }
  function marksShort(meta) {
    const wrap = t("span", "chg-marks");
    for (const [key, label] of [["staged", "staged"], ["unstaged", "unstaged"], ["untracked", "new"], ["conflict", "conflict"], ["committed", "committed"]]) {
      if (!meta.flags || !meta.flags[key]) continue;
      const dot = t("span", "chg-mark chg-m-" + key); dot.title = label; dot.setAttribute("aria-label", label); wrap.append(dot);
    }
    return wrap;
  }
  function markActive() {
    const top = scrollTop() + 80;
    let current = "";
    for (const section of ordered()) { if (section.card.el.getBoundingClientRect().top <= top) current = section.meta.path; else break; }
    if (current === activePath) return;
    activePath = current;
    const reached = sections.get(current); if (reached) reached.card.updated.hidden = true;
    for (const row of rows.children) row.classList.toggle("on", row.dataset.path === activePath);
  }

  // ── summary / reconcile
  function reconcile(summary) {
    const anchor = anchorNow() || lastAnchor;
    st.summary = summary; st.revision = summary.revision;
    const keep = new Set(summary.files.map((f) => f.path));
    for (const section of [...sections.values()]) if (!keep.has(section.meta.path)) dropSection(section);
    summary.files.forEach((meta, index) => {
      let section = sections.get(meta.path);
      if (!section) section = makeSection(meta, index);
      else {
        const sigChanged = section.meta.sig !== meta.sig;
        const headChanged = JSON.stringify([section.meta.status, section.meta.additions, section.meta.deletions, section.meta.flags, section.meta.mode, section.meta.oldPath]) !== JSON.stringify([meta.status, meta.additions, meta.deletions, meta.flags, meta.mode, meta.oldPath]);
        section.meta = meta;
        if (headChanged) section.card.repaint(meta);
        if (sigChanged && section.state === "ready") { if (section.card.isOpen()) load(section, true); else { section.state = "idle"; destroyBody(section); section.card.body.replaceChildren(); section.card.updated.hidden = false; } }
        else if (sigChanged && section.state === "error") section.state = "idle";
      }
      const at = sectionsEl.children[index];
      if (at !== section.card.el) sectionsEl.insertBefore(section.card.el, at || null);
    });
    empty.hidden = summary.files.length > 0;
    if (!summary.files.length) {
      empty.replaceChildren(t("b", "", EMPTY[st.scope] || "No changes."));
      if (st.scope === "branch" && summary.base && summary.base.fallback) empty.append(t("span", "", "There is no base branch to compare against here."));
      else if (st.scope === "branch") empty.append(t("span", "", "Compared with " + (summary.base && summary.base.label || "the base") + "."));
    }
    const more = [];
    if (summary.truncated) more.push(summary.truncated + " more changed files are not listed.");
    const un = summary.untracked || {};
    if (un.more) more.push(un.more + " more untracked files are not shown.");
    if (un.directories) more.push(un.directories + " untracked " + (un.directories === 1 ? "folder is" : "folders are") + " not expanded (too many files to list).");
    if (un.unknown) more.push("Untracked files could not be listed (too many of them).");
    notice.hidden = !more.length; notice.textContent = more.join(" ");
    paintList();
    for (const section of sections.values()) if (section.state === "idle" && section.card.isOpen() && inView(section)) ensure(section);
    restore(anchor); markActive();
  }
  function inView(section) {
    const r = section.card.el.getBoundingClientRect(), s = scroll.getBoundingClientRect();
    return !s.height || (r.top < s.bottom + 800 && r.bottom > s.top - 800);
  }

  const clock = () => { const d = new Date(); return d.toTimeString().slice(0, 8); };
  function paintFoot(error) {
    foot.className = "chg-foot" + (error ? " bad" : "");
    const s = st.summary;
    const base = s && st.scope === "branch" && s.base ? "base " + s.base.label + (s.base.fallback ? " (none found)" : "") + " · " : "";
    const where = s && s.branch ? s.branch + " · " : "";
    foot.textContent = error ? "Couldn’t refresh: " + error + " · retrying" : where + base + (checkedAt ? "checked " + clock() : "");
  }

  let inflight = "";
  async function refresh(manual) {
    if (disposed || !st.info) return;
    const key = [st.wt, st.scope, st.base].join("\0");
    // The same request is already out: ask for one more round afterwards. A different one (the reader switched scope,
    // base or worktree) starts at once, and the older answer is dropped when it arrives.
    if (refreshing && key === inflight) { if (manual === "force") again = "force"; else if (!again) again = true; return; }
    refreshing = true; inflight = key;
    const mine = ++seq;
    try {
      const summary = await api("summary", { sessionId, wt: st.wt, scope: st.scope, base: st.base });
      if (disposed || mine !== seq) return;
      checkedAt = Date.now(); failures = 0;
      if (summary.revision !== st.revision || manual === "force") reconcile(summary);
      paintFoot("");
    } catch (error) {
      if (disposed || mine !== seq) return;
      failures++;
      if (!st.summary) { showFatal(error); } else paintFoot(error.message);
    } finally {
      if (mine === seq) { refreshing = false; if (again) { const next = again; again = false; refresh(next === "force" ? "force" : undefined); } }
    }
  }
  function showFatal(error) {
    totals.textContent = "";
    empty.hidden = false;
    const retry = t("button", "chg-btn chg-retry", "Retry"); retry.type = "button"; retry.addEventListener("click", () => { empty.hidden = true; refresh(); });
    const message = error.code === "not_a_repo" ? "This session’s folder is not a Git repository." : error.code === "no_git" ? "Git was not found on this machine." : error.code === "unsafe_config" ? "This repository’s Git settings can’t be read safely, so its changes are not shown." : error.message || "The changes could not be read.";
    empty.replaceChildren(t("b", "", message));
    if (error.code !== "not_a_repo" && error.code !== "no_git") empty.append(retry);
    paintFoot("");
    foot.textContent = "";
  }

  // ── polling: a cheap summary while the view is visible; nothing while it is hidden
  const visible = () => !disposed && root.isConnected && !root.hidden && !(root.parentNode && root.parentNode.hidden) && (typeof document.visibilityState !== "string" || document.visibilityState !== "hidden") && (typeof root.getClientRects !== "function" || root.getClientRects().length > 0);
  function schedule() {
    clearTimeout(timer);
    if (disposed) return;
    // after repeated failures (a server that is down, a repository that went away) poll less often
    timer = setTimeout(() => { if (visible()) refresh(); schedule(); }, POLL_MS * Math.min(10, 1 + Math.floor(failures / 3)));
  }
  const onVisible = () => { if (visible()) refresh(); };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  // ── navigation
  const headRoom = () => { const head = sectionsEl.querySelector(".chg-fhead"); return (head ? head.getBoundingClientRect().height : 36) + 10; };
  function scrollToY(top) { scroll.scrollTop += top - (scrollTop() + headRoom()); }
  function hunkTops() {
    const out = [];
    for (const section of ordered()) {
      if (section.state !== "ready" || !section.card.isOpen()) continue;
      if (section.controller) for (const y of section.controller.hunkTops()) out.push({ y, section });
      else if (section.patch) for (const el of section.patch.body.querySelectorAll("[data-hunk]")) out.push({ y: el.getBoundingClientRect().top, section });
    }
    return out.sort((a, b) => a.y - b.y);
  }
  function goHunk(direction) {
    const ref = scrollTop() + headRoom();
    const tops = hunkTops();
    const target = direction > 0 ? tops.find((t) => t.y > ref + 3) : [...tops].reverse().find((t) => t.y < ref - 3);
    if (target) { scrollToY(target.y); lastAnchor = anchorNow(); return true; }
    return goFile(direction);
  }
  function currentIndex() {
    const list_ = ordered(); const top = scrollTop() + headRoom() + 2;
    let at = -1;
    list_.forEach((section, index) => { if (section.card.el.getBoundingClientRect().top <= top) at = index; });
    return { list: list_, at };
  }
  function goFile(direction) {
    const { list: files, at } = currentIndex();
    const target = files[Math.max(0, Math.min(files.length - 1, at + direction))];
    if (!target || (direction < 0 && at <= 0 && scroll.scrollTop <= 0)) return false;
    return goToFile(target.meta.path);
  }
  function goToFile(path) {
    const section = sections.get(path); if (!section) return false;
    if (!section.card.isOpen()) { section.card.set(true); section.userOpen = true; }
    ensure(section);
    scroll.scrollTop += section.card.el.getBoundingClientRect().top - scrollTop();
    lastAnchor = anchorNow(); section.card.updated.hidden = true;
    return true;
  }
  root.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (!event.altKey && event.key === "]") { event.preventDefault(); goHunk(1); }
    else if (!event.altKey && event.key === "[") { event.preventDefault(); goHunk(-1); }
    else if (event.altKey && event.key === "ArrowDown") { event.preventDefault(); goFile(1); }
    else if (event.altKey && event.key === "ArrowUp") { event.preventDefault(); goFile(-1); }
  });
  nextHunk.addEventListener("click", () => goHunk(1)); prevHunk.addEventListener("click", () => goHunk(-1));
  nextFile.addEventListener("click", () => goFile(1)); prevFile.addEventListener("click", () => goFile(-1));
  refreshButton.addEventListener("click", () => refresh("force"));

  // ── controls
  const paintControls = () => {
    for (const [value, b] of scopeButtons) { b.classList.toggle("on", value === st.scope); b.setAttribute("aria-pressed", String(value === st.scope)); }
    scopeSelect.value = st.scope;
    baseSelect.hidden = st.scope !== "branch";
    const mode = effectiveMode();
    unifiedButton.classList.toggle("on", mode === "unified"); splitButton.classList.toggle("on", mode === "split");
    unifiedButton.setAttribute("aria-pressed", String(mode === "unified")); splitButton.setAttribute("aria-pressed", String(mode === "split"));
    modeGroup.hidden = st.narrow; splitButton.disabled = st.narrow;
    wrapButton.classList.toggle("on", effectiveWrap()); wrapButton.setAttribute("aria-pressed", String(effectiveWrap()));
    root.classList.toggle("narrow", st.narrow);
  };
  function setScope(scope) {
    if (scope === st.scope) return;
    st.scope = scope; st.scopeByTree.set(st.wt, scope);
    resetSections(); paintControls(); refresh("force");
  }
  function resetSections() {
    for (const section of [...sections.values()]) dropSection(section);
    st.summary = null; st.revision = ""; rows.replaceChildren(); totals.textContent = "Reading changes…"; empty.hidden = true; lastAnchor = null; activePath = "";
    scroll.scrollTop = 0;
  }
  for (const [value, b] of scopeButtons) b.addEventListener("click", () => setScope(value));
  scopeSelect.addEventListener("change", () => setScope(scopeSelect.value));
  const setMode = (mode) => {
    prefs.mode = mode; store_.set(MODE_KEY, mode); paintControls(); applyMode();
  };
  function applyMode() {
    const anchor = anchorNow() || lastAnchor;
    for (const section of sections.values()) if (section.controller) { section.controller.setMode(effectiveMode()); section.controller.setWrap(effectiveWrap()); }
    restore(anchor);
  }
  unifiedButton.addEventListener("click", () => setMode("unified")); splitButton.addEventListener("click", () => { if (!st.narrow) setMode("split"); });
  wrapButton.addEventListener("click", () => {
    prefs.wrap = !effectiveWrap(); store_.set(WRAP_KEY, prefs.wrap ? "1" : "0"); paintControls();
    for (const section of sections.values()) if (section.controller) section.controller.setWrap(prefs.wrap);
  });
  baseSelect.addEventListener("change", () => {
    st.base = baseSelect.value; if (st.info) store_.set(baseKey(st.info.repoKey), st.base);
    resetSections(); refresh("force");
  });
  treeSelect.addEventListener("change", async () => {
    st.wt = treeSelect.value; resetSections();
    try { st.info = await api("info", { sessionId, wt: st.wt }); } catch (error) { showFatal(error); return; }
    st.scope = st.scopeByTree.get(st.wt) || st.info.defaultScope; paintControls(); refresh("force");
  });
  filter.addEventListener("input", () => { st.filter = filter.value; paintList(); });
  const toggleDrawer = () => { const on = !list.classList.contains("open"); list.classList.toggle("open", on); scrim.classList.toggle("open", on); };
  filesButton.addEventListener("click", toggleDrawer); scrim.addEventListener("click", toggleDrawer);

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

  // ── start
  function fillTrees(info) {
    treeSelect.hidden = info.worktrees.length < 2;
    treeSelect.replaceChildren(...info.worktrees.map((tree) => { const o = t("option", "", tree.name + (tree.branch ? " · " + tree.branch : tree.detached ? " · detached" : "")); o.value = tree.id; return o; }));
    treeSelect.value = info.selected;
  }
  function fillBases(info) {
    const auto = t("option", "", "Auto base"); auto.value = "";
    baseSelect.replaceChildren(auto, ...info.bases.map((name) => { const o = t("option", "", name); o.value = name; return o; }));
    const remembered = store_.get(baseKey(info.repoKey)) || "";
    st.base = info.bases.includes(remembered) ? remembered : "";
    baseSelect.value = st.base;
  }
  (async () => {
    try {
      st.info = await api("info", { sessionId });
    } catch (error) { if (!disposed) showFatal(error); return; }
    if (disposed) return;
    st.wt = st.info.selected; st.scope = st.info.defaultScope; st.scopeByTree.set(st.wt, st.scope);
    fillTrees(st.info); fillBases(st.info); measure(); paintControls();
    await refresh("force"); schedule();
  })();
  paintControls();

  // The keys work only while focus is inside the view, so take focus when the tab is opened (not when it is restored
  // in the background, which must not steal it from what the reader is doing).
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
    if (io) io.disconnect(); if (ro) ro.disconnect(); if (sizeObserver) sizeObserver.disconnect();
    for (const section of sections.values()) destroyBody(section);
  };
  // test hooks
  root._changes = { sections, refresh: () => refresh("force"), state: st, goHunk, goFile, hunkTops };
  return root;
}

// ── the header action and the workspace tab ─────────────────────────────────────────────────────────────────
const open = (sessionId, options = {}) => {
  const session = store.sessions.get(sessionId);
  if (!session) return false;
  return openWorkspaceTab("$core", { id: "changes", title: "Changes", build: () => buildChanges(session, { focus: !options.background }) }, { sessionId, ...options });
};

// ── `clideck show --kind diff`: the same file sections over a pasted patch ────────────────────────────────────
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
      const meta = { path: file.name || "(patch)", oldPath: file.status === "R" || file.status === "C" ? file.oldPath : "", status: file.status, additions: file.additions, deletions: file.deletions,
        mode: file.oldMode && file.newMode && file.oldMode !== file.newMode ? [file.oldMode, file.newMode] : undefined };
      const card = fileCard(meta, { open: true });
      if (file.binary) card.body.append(noteCard("Binary file", ["No text diff is shown for binary files."]));
      else if (!file.hunks.length) card.body.append(noteCard(file.status === "R" ? "Renamed" + (file.similarity ? " (" + file.similarity + "% similar)" : "") : file.status === "D" ? "Deleted" : file.status === "A" ? "Added (empty)" : "No content change", file.oldMode && file.newMode ? ["Mode " + file.oldMode + " → " + file.newMode] : []));
      else card.body.append(buildPatchBody(file));
      wrap.append(card.el);
      if (file.hunks.length) file.paint = true;
    }
    host.replaceChildren(summary, wrap);
    // Colours where the language is known; the plain rows stay if the bundle is unavailable.
    loadBundle().then((b) => Promise.all(files.filter((f) => f.paint && b.highlightSnippets).map((f) => paintPatchTokens(f, b.highlightSnippets)))).catch(() => {});
  }).catch((error) => {
    const box = t("div", "cd-error"); box.setAttribute("role", "alert"); box.textContent = "Couldn’t load this content" + (error && error.message ? " — " + error.message : ".");
    host.replaceChildren(box); report("Couldn’t load this diff preview" + (error && error.message ? ": " + error.message : "."));
  });
  return host;
}

export function initChangesView() {
  // The plugin's terminal-header button gives way to this view (the plugin itself stays installed as a fallback).
  setActionFilter((action, placement) => !(placement === "terminal.header" && action.pluginId === "git-diff" && action.id === "open"));
  registerAction("fork-changes", { id: "open", label: "Git changes", icon: "⑂", description: "See what has changed in this session’s folder.", placements: ["terminal.header"] },
    async (kind, id, context) => { if (kind === "run-action") open(context && context.session && context.session.id); });
  registerRestorer("workspace:$core/changes", (sessionId) => { open(sessionId, { background: true }); });
  const original = viewerFor("diff");
  if (original && typeof original.build === "function") registerCoreViewer({ kind: "diff", icon: original.icon, build: (item, report) => buildDiffKind(item, report) });
}
export { buildChanges, buildDiffKind };
