// Fork: DOM construction and stateless presentation helpers for the Changes view.
import { h } from "../util.js";
import { svgMarkup } from "../fork-util.js";
import { t, noteCard, counts, countOptions, bytesLabel, badge } from "../fork-diff-ui.js";

export const SCOPES = [["uncommitted", "Uncommitted"], ["staged", "Staged"], ["unstaged", "Unstaged"], ["branch", "Branch vs base"]];
export const EMPTY = {
  uncommitted: "No uncommitted changes.",
  staged: "Nothing is staged.",
  unstaged: "No unstaged changes.",
  branch: "This branch has no changes against its base.",
};

const ICONS = {
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  prevFile: '<path d="M7 5h10"/><path d="M6 15l6-6 6 6"/>',
  nextFile: '<path d="M7 19h10"/><path d="M6 9l6 6 6-6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  wrap: '<path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M14 15l-2 3 2 3"/><path d="M3 18h5"/>',
  files: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  repo: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7v10"/><path d="M18 11c0 4-6 3-12 6"/>',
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
  const repoText = t("span", "chg-btn-text chg-repo-text", "Repository"); repoButton.append(repoText);
  repoButton.setAttribute("aria-haspopup", "dialog"); repoButton.setAttribute("aria-expanded", "false");
  const treeSelect = t("select", "chg-select chg-wt"); treeSelect.setAttribute("aria-label", "Worktree"); treeSelect.hidden = true;
  const scopeGroup = t("div", "chg-seg"); scopeGroup.setAttribute("role", "group"); scopeGroup.setAttribute("aria-label", "Scope");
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
  bar.append(filesButton, repoButton, treeSelect, scopeGroup, scopeSelect, baseSelect, spacer, modeGroup, wrapButton, navGroup, refreshButton);

  const main = t("div", "chg-main");
  const list = t("aside", "chg-list"); list.setAttribute("aria-label", "Changed files");
  const listHead = t("div", "chg-list-head");
  const totals = t("div", "chg-totals", "Reading changes…");
  const filter = t("input", "chg-filter"); filter.type = "search"; filter.placeholder = "Filter files";
  filter.setAttribute("aria-label", "Filter files"); filter.spellcheck = false;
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

  return {
    root, bar, filesButton, filesText, repoButton, repoText, treeSelect, scopeGroup, scopeButtons, scopeSelect, baseSelect,
    modeGroup, unifiedButton, splitButton, wrapButton, prevHunk, nextHunk, prevFile, nextFile, refreshButton,
    list, totals, filter, rows, scrim, scroll, notice, sectionsEl, empty, foot,
  };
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

function nameOnly(meta) {
  const wrap = t("span", "chg-name"); wrap.title = meta.path + (meta.oldPath ? "  \u2190 " + meta.oldPath : "");
  const slash = meta.path.lastIndexOf("/");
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

export function renderFileList(dom, summary, filterText, activePath, onPick) {
  dom.rows.replaceChildren();
  const q = filterText.trim().toLowerCase();
  if (!summary) return;
  for (const meta of summary.files) {
    if (q && !(meta.path.toLowerCase().includes(q) || (meta.oldPath || "").toLowerCase().includes(q))) continue;
    const row = t("button", "chg-row" + (meta.path === activePath ? " on" : ""));
    row.type = "button"; row.setAttribute("role", "listitem"); row.dataset.path = meta.path; row.title = meta.path;
    row.append(badge(meta.status), nameOnly(meta), marksShort(meta), counts(meta.additions, meta.deletions, countOptions(meta)));
    row.addEventListener("click", () => onPick(meta.path));
    dom.rows.append(row);
  }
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
  notice.hidden = !more.length;
  notice.textContent = more.join(" ");
}

export function renderFooter(foot, summary, scope, checkedAt, error) {
  foot.className = "chg-foot" + (error ? " bad" : "");
  const base = summary && scope === "branch" && summary.base
    ? "base " + summary.base.label + (summary.base.fallback ? " (none found)" : "") + " · "
    : "";
  const where = summary && summary.branch ? summary.branch + " · " : "";
  const clock = checkedAt ? "checked " + new Date().toTimeString().slice(0, 8) : "";
  foot.textContent = error ? "Couldn’t refresh: " + error + " · retrying" : where + base + clock;
}

// `chooser(container)` fills the message with the repository list (the session folder is not a repository).
export function renderFatal(dom, error, onRetry, chooser) {
  dom.totals.textContent = "";
  dom.empty.hidden = false;
  const retry = t("button", "chg-btn chg-retry", "Retry");
  retry.type = "button";
  retry.addEventListener("click", () => { dom.empty.hidden = true; onRetry(); });
  const choosing = !!chooser && (error.code === "not_a_repo" || error.code === "bad_repo");
  const message = choosing ? "This folder is not a Git repository. Choose one to look at."
    : error.code === "not_a_repo" ? "This folder is not a Git repository."
    : error.code === "no_git" ? "Git was not found on this machine."
    : error.code === "unsafe_config" ? "This repository’s Git settings can’t be read safely, so its changes are not shown."
    : error.message || "The changes could not be read.";
  dom.empty.replaceChildren(t("b", "", message));
  if (choosing) chooser(dom.empty);
  else if (error.code !== "not_a_repo" && error.code !== "no_git") dom.empty.append(retry);
  dom.foot.className = "chg-foot";
  dom.foot.textContent = "";
}
