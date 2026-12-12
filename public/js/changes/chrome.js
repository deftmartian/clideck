// Fork: DOM construction and stateless presentation helpers for the Changes view.
import { h } from "../util.js";
import { svgMarkup } from "../fork-util.js";
import { t, noteCard, counts, countOptions, bytesLabel, badge } from "../fork-diff-ui.js";
import { layoutTree } from "./tree.js";
import { paintActiveRows } from "./navigation.js";

// The live scopes. A pinned commit or range (`scope=pinned`) is not one of them: it has its own tab and no scope control.
export const SCOPES = [["uncommitted", "Uncommitted"], ["staged", "Staged"], ["unstaged", "Unstaged"], ["branch", "Branch vs base"]];
export const EMPTY = {
  uncommitted: "No uncommitted changes.",
  staged: "Nothing is staged.",
  unstaged: "No unstaged changes.",
  branch: "This branch has no changes against its base.",
  pinned: "No differences between these two commits.",
};
const MAX_DEPTH = 6;   // indentation stops here, so a deep tree still fits the 300 px list

const ICONS = {
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  prevFile: '<path d="M7 5h10"/><path d="M6 15l6-6 6 6"/>',
  nextFile: '<path d="M7 19h10"/><path d="M6 9l6 6 6-6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  wrap: '<path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M14 15l-2 3 2 3"/><path d="M3 18h5"/>',
  files: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  repo: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7v10"/><path d="M18 11c0 4-6 3-12 6"/>',
  pin: '<path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
};
const icon = (name) => svgMarkup(ICONS[name], { size: 15, strokeWidth: 1.9 });
const button = (cls, label, inner) => {
  const b = h("button", "chg-btn " + cls, inner);
  b.type = "button"; b.title = label; b.setAttribute("aria-label", label);
  return b;
};

export function createChangesDom() {
  const root = t("section", "chg-root"); root.setAttribute("aria-label", "Changes"); root.tabIndex = -1;
  const bar = t("div", "chg-bar");
  const filesButton = button("chg-files-btn", "Show the file list", icon("files"));
  const filesText = t("span", "chg-btn-text", "Files"); filesButton.append(filesText);
  const repoButton = button("chg-repo-btn", "Choose a repository", icon("repo"));
  const repoText = t("span", "chg-btn-text chg-repo-text", "Repository");
  // The checked-out branch, dim, inside the same button (no third control to wrap the bar). With two or more worktrees
  // the worktree select names it instead, and this stays hidden.
  const repoBranch = t("span", "chg-repo-branch"); repoBranch.hidden = true;
  repoButton.append(repoText, repoBranch);
  repoButton.setAttribute("aria-haspopup", "dialog"); repoButton.setAttribute("aria-expanded", "false");
  const treeSelect = t("select", "chg-select chg-wt"); treeSelect.setAttribute("aria-label", "Worktree"); treeSelect.hidden = true;
  // A pinned tab's header: the repository and the commit or range, as text (never markup), with the ids in full.
  const pin = t("span", "chg-pin"); pin.hidden = true; pin.setAttribute("role", "note");
  const pinRepo = t("b", "chg-pin-repo"), pinLabel = t("span", "chg-pin-label");
  pin.append(h("span", "chg-pin-icon", icon("pin")), pinRepo, pinLabel);
  const scopeGroup = t("div", "chg-seg chg-scope-seg"); scopeGroup.setAttribute("role", "group"); scopeGroup.setAttribute("aria-label", "Scope");
  const scopeButtons = new Map();
  for (const [value, label] of SCOPES) {
    const b = t("button", "chg-seg-btn", label); b.type = "button"; b.dataset.scope = value;
    scopeButtons.set(value, b); scopeGroup.append(b);
  }
  const scopeSelect = t("select", "chg-select chg-scope-select"); scopeSelect.setAttribute("aria-label", "Scope");
  for (const [value, label] of SCOPES) { const o = t("option", "", label); o.value = value; scopeSelect.append(o); }
  const baseSelect = t("select", "chg-select chg-base"); baseSelect.setAttribute("aria-label", "Base branch"); baseSelect.hidden = true;
  const spacer = t("span", "chg-spacer");
  const modeGroup = t("div", "chg-seg chg-mode-seg"); modeGroup.setAttribute("role", "group"); modeGroup.setAttribute("aria-label", "Layout");
  const unifiedButton = t("button", "chg-seg-btn", "Unified"), splitButton = t("button", "chg-seg-btn", "Split");
  for (const b of [unifiedButton, splitButton]) b.type = "button";
  unifiedButton.dataset.mode = "unified"; splitButton.dataset.mode = "split"; modeGroup.append(unifiedButton, splitButton);
  const wrapButton = button("chg-wrap", "Line wrap", icon("wrap"));
  const prevHunk = button("chg-prev-hunk", "Previous change ([)", icon("up"));
  const nextHunk = button("chg-next-hunk", "Next change (])", icon("down"));
  const prevFile = button("chg-prev-file", "Previous file (Alt+Up)", icon("prevFile"));
  const nextFile = button("chg-next-file", "Next file (Alt+Down)", icon("nextFile"));
  const refreshButton = button("chg-refresh", "Refresh", icon("refresh"));
  const navGroup = t("div", "chg-nav"); navGroup.append(prevHunk, nextHunk, prevFile, nextFile);
  bar.append(filesButton, repoButton, pin, treeSelect, scopeGroup, scopeSelect, baseSelect, spacer, modeGroup, wrapButton, navGroup, refreshButton);

  const main = t("div", "chg-main");
  const list = t("aside", "chg-list"); list.setAttribute("aria-label", "Changed files");
  const listHead = t("div", "chg-list-head");
  const totals = t("div", "chg-totals", "Reading changes…");
  const filter = t("input", "chg-filter"); filter.type = "search"; filter.placeholder = "Filter files";
  filter.setAttribute("aria-label", "Filter files"); filter.spellcheck = false;
  const viewGroup = t("div", "chg-seg chg-view-seg"); viewGroup.setAttribute("role", "group"); viewGroup.setAttribute("aria-label", "File list layout");
  const listButton = t("button", "chg-seg-btn", "List"), treeButton = t("button", "chg-seg-btn", "Tree");
  for (const b of [listButton, treeButton]) b.type = "button";
  listButton.dataset.view = "list"; treeButton.dataset.view = "tree"; viewGroup.append(listButton, treeButton);
  const listTools = t("div", "chg-list-tools"); listTools.append(filter, viewGroup);
  listHead.append(totals, listTools);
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

  return {
    root, bar, filesButton, filesText, repoButton, repoText, repoBranch, pin, pinRepo, pinLabel, treeSelect, scopeGroup, scopeButtons, scopeSelect, baseSelect,
    modeGroup, unifiedButton, splitButton, wrapButton, prevHunk, nextHunk, prevFile, nextFile, refreshButton,
    list, totals, filter, viewGroup, listButton, treeButton, rows, scrim, scroll, notice, sectionsEl, empty, foot,
  };
}

// A branch as the toolbar shows it: "main", or "@1a2b3c4" for a detached HEAD (the server says "detached at 1a2b3c4").
export const shortBranch = (branch) => { const m = /^detached at (\S+)$/.exec(branch || ""); return m ? "@" + m[1] : (branch || ""); };

// The pinned header: "repo · Commit 32a85a3 (vs first parent)", capped, as text; the full ids in its tooltip.
const capText = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);
export function paintPin(dom, pinned) {
  dom.pin.hidden = !pinned;
  if (!pinned) return;
  dom.pinRepo.textContent = capText(pinned.repoName || "Repository", 40);
  dom.pinLabel.textContent = capText(pinned.label || pinned.from.slice(0, 7) + ".." + pinned.to.slice(0, 7), 80);
  dom.pin.title = "Pinned: " + pinned.from + " → " + pinned.to + (pinned.mergeFirstParent ? " (a merge, against its first parent)" : "") + ". It does not refresh.";
}

export function noteBar(data) {
  const parts = [];
  if (data.eol && data.eol.old !== data.eol.new && data.eol.old !== "none" && data.eol.new !== "none") {
    parts.push("Line endings " + data.eol.old.toUpperCase() + " → " + data.eol.new.toUpperCase() + " (compared as LF)");
  }
  if (data.lossy) parts.push("Not valid UTF-8: shown with replacement characters");
  if (data.flags && data.flags.conflict) parts.unshift("Merge conflict: the conflict markers below are part of the file");
  return parts.length ? t("div", "chg-fallback", parts.join(" · ")) : null;
}

export function cardFor(data) {
  const sizes = data.sizes || {};
  const sizeLine = (sizes.old != null || sizes.new != null)
    ? [(sizes.old != null ? bytesLabel(sizes.old) : "–") + " → " + (sizes.new != null ? bytesLabel(sizes.new) : "–")]
    : [];
  if (data.kind === "binary") return noteCard("Binary file", [...sizeLine, "No text diff is shown for binary files."]);
  if (data.kind === "submodule") {
    return noteCard("Submodule", [
      data.oldOid ? "was " + data.oldOid.slice(0, 10) : "new submodule",
      data.newOid ? "now " + data.newOid.slice(0, 10) : "the checked-out commit changed",
    ]);
  }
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

// In the tree the folder row above says where a file is, so its row names the file only; the full path stays in the
// tooltip and a rename still says where it came from.
function nameOnly(meta, short = false) {
  const wrap = t("span", "chg-name"); wrap.title = meta.path + (meta.oldPath ? "  \u2190 " + meta.oldPath : "");
  const slash = meta.path.lastIndexOf("/");
  if (slash >= 0 && !short) wrap.append(t("span", "chg-dir", meta.path.slice(0, slash + 1)));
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

const depthOf = (el, depth) => el.style.setProperty("--chg-depth", String(Math.min(depth, MAX_DEPTH)));

function fileRow(meta, onPick, depth, tree) {
  const row = t("button", "chg-row");
  row.type = "button"; row.setAttribute("role", "listitem"); row.dataset.path = meta.path; row.title = meta.path;
  if (tree) depthOf(row, depth);
  row.append(badge(meta.status), nameOnly(meta, tree), marksShort(meta), counts(meta.additions, meta.deletions, countOptions(meta)));
  row.addEventListener("click", () => onPick(meta.path));
  return row;
}

// A folder: a list item holding one toggle button (aria-expanded), keyed by its real path in data-dir. A compacted
// chain (`src/fork`) is one row whose key is its deepest folder.
// `filtering`: a filter is typed, so every folder is drawn open whatever its state; its toggle is disabled rather
// than flipping a state the reader cannot see until the filter is cleared.
function dirRow(row, onToggle, filtering) {
  const el = t("div", "chg-dir-row"); el.setAttribute("role", "listitem");
  el.dataset.dir = row.path; el.dataset.collapsed = row.open ? "0" : "1";
  depthOf(el, row.depth);
  const toggle = h("button", "chg-dir-btn", icon("chevron")); toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(row.open)); toggle.title = filtering ? "Clear the filter to open or close folders" : row.path + "/";
  toggle.setAttribute("aria-label", row.label + ", " + row.count + (row.count === 1 ? " changed file" : " changed files"));
  toggle.append(t("span", "chg-dir-name", row.label), t("span", "chg-dir-count", String(row.count)));
  if (filtering) toggle.disabled = true;
  toggle.addEventListener("click", () => onToggle(row.path));   // the view ignores it while filtering, too
  el.append(toggle);
  return el;
}

// The files a filter keeps, in the order given (List: the server's; Tree: re-laid out below).
export const filterFiles = (files, filterText) => {
  const q = filterText.trim().toLowerCase();
  return q ? files.filter((meta) => meta.path.toLowerCase().includes(q) || (meta.oldPath || "").toLowerCase().includes(q)) : files;
};

// `view`: { tree, collapsed (Set of real folder paths), onToggle(path) }. With a filter typed every folder is open.
export function renderFileList(dom, summary, filterText, activePath, onPick, view = {}) {
  dom.rows.replaceChildren();
  if (!summary) return;
  const files = filterFiles(summary.files, filterText);
  if (view.tree) {
    const filtering = !!filterText.trim();
    const { rows } = layoutTree(files, { collapsed: view.collapsed, expandAll: filtering });
    for (const row of rows) dom.rows.append(row.kind === "dir" ? dirRow(row, view.onToggle || (() => {}), filtering) : fileRow(row.meta, onPick, row.depth, true));
  } else for (const meta of files) dom.rows.append(fileRow(meta, onPick, 0, false));
  paintActiveRows(dom.rows, activePath);
  dom.totals.textContent = "";
  const total = summary.totals;
  dom.totals.append(t("b", "", String(total.files)), document.createTextNode(total.files === 1 ? " file " : " files "), counts(total.additions, total.deletions));
  dom.filesText.textContent = "Files " + total.files;
}

export function renderEmptyState(empty, scope, summary) {
  empty.hidden = summary.files.length > 0;
  if (summary.files.length) return;
  empty.replaceChildren(t("b", "", EMPTY[scope] || "No changes."));
  if (scope === "branch" && summary.base && summary.base.fallback) empty.append(t("span", "", "There is no base branch to compare against here."));
  else if (scope === "branch") empty.append(t("span", "", "Compared with " + ((summary.base && summary.base.label) || "the base") + "."));
}

export function renderNotices(notice, summary) {
  const more = [];
  if (summary.truncated) more.push(summary.truncated + " more changed files are not listed.");
  const un = summary.untracked || {};
  if (un.more) more.push(un.more + " more untracked files are not shown.");
  if (un.directories) more.push(un.directories + " untracked " + (un.directories === 1 ? "folder is" : "folders are") + " not expanded (too many files to list).");
  if (un.unknown) more.push("Untracked files could not be listed (too many of them).");
  if (summary.countsUnknown && summary.countsReason === "timeout") more.push("Line counts are not shown: counting them took longer than " + (Number(summary.timeoutSeconds) || 15) + " s.");
  else if (summary.countsUnknown) more.push("Line counts are not shown: this clone does not have every file's contents (a partial clone).");
  notice.hidden = !more.length;
  notice.textContent = more.join(" ");
}

export function renderFooter(foot, summary, scope, checkedAt, error) {
  foot.className = "chg-foot" + (error ? " bad" : "");
  if (scope === "pinned") {   // fixed ids: nothing to check again, so no clock
    const p = summary && summary.pinned;
    foot.textContent = error ? "Couldn’t load: " + error : p ? "pinned · " + p.from.slice(0, 10) + " → " + p.to.slice(0, 10) + " · does not refresh" : "";
    return;
  }
  const base = summary && scope === "branch" && summary.base
    ? "base " + summary.base.label + (summary.base.fallback ? " (none found)" : "") + " · "
    : "";
  const where = summary && summary.branch ? summary.branch + " · " : "";
  const clock = checkedAt ? "checked " + new Date().toTimeString().slice(0, 8) : "";
  foot.textContent = error ? "Couldn’t refresh: " + error + " · retrying" : where + base + clock;
}

// `chooser(container)` fills the message with the repository list (the session folder is not a repository).
// `pinned`: the pinned tab, which has no list. Its repository id is gone (the engine restarted): only a new
// `clideck changes` can name it again, so there is nothing to retry.
export function renderFatal(dom, error, onRetry, chooser, { pinned = false } = {}) {
  dom.totals.textContent = "";
  dom.empty.hidden = false;
  const retry = t("button", "chg-btn chg-retry", "Retry");
  retry.type = "button";
  retry.addEventListener("click", () => { dom.empty.hidden = true; onRetry(); });
  const choosing = !!chooser && (error.code === "not_a_repo" || error.code === "bad_repo");
  const expired = pinned && error.code === "bad_repo";
  const message = expired ? "This pinned diff has expired; run `clideck changes` again."
    : choosing ? "This folder is not a Git repository. Choose one to look at."
    : error.code === "not_a_repo" ? "This folder is not a Git repository."
    : error.code === "no_git" ? "Git was not found on this machine."
    : error.code === "unsafe_config" ? "This repository’s Git settings can’t be read safely, so its changes are not shown."
    : error.message || "The changes could not be read.";
  dom.empty.replaceChildren(t("b", "", message));
  if (choosing) chooser(dom.empty);
  else if (!expired && error.code !== "not_a_repo" && error.code !== "no_git") dom.empty.append(retry);
  dom.foot.className = "chg-foot";
  dom.foot.textContent = "";
}
