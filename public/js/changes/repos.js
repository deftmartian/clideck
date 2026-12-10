// Fork: the Changes view's repository chooser. A filterable listbox of the repositories the server found
// (GET /api/changes/repos), with "Browse…" (scan another folder), "Rescan" and "Session folder" (go back).
// It is a popover under the repository button, a full-width sheet in the narrow layout, or - when the session
// folder is not a repository - the body of the "not a repository" message. Plain DOM; the view owns the data.
import { t } from "../fork-diff-ui.js";

const WHERE = { session: "session folder", live: "where the agent is", below: "", nearby: "next to the session folder", above: "above" };
const KIND = { worktree: "worktree", submodule: "submodule" };

export function matches(repo, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [repo.name, repo.rel, repo.path, repo.branch, KIND[repo.kind] || ""].join("\n").toLowerCase();
  return words.every((word) => hay.includes(word));
}

// options: { onPick(repo), onBrowse(), onRescan(), onReset(), onClose() }
export function createRepoPicker(options) {
  const el = t("div", "chg-repos"); el.hidden = true;
  const head = t("div", "chg-repos-head");
  const filter = t("input", "chg-repos-filter"); filter.type = "search"; filter.placeholder = "Filter repositories";
  filter.setAttribute("aria-label", "Filter repositories"); filter.spellcheck = false; filter.autocomplete = "off";
  const actions = t("div", "chg-repos-actions");
  const mk = (label, text) => { const b = t("button", "chg-btn", text); b.type = "button"; b.title = label; b.setAttribute("aria-label", label); return b; };
  const browse = mk("Choose a folder to look in", "Browse…");
  const rescan = mk("Look again", "Rescan");
  const reset = mk("Use the session’s own folder", "Session folder");
  const close = mk("Close", "Close"); close.classList.add("chg-repos-close");
  actions.append(browse, rescan, reset, close);
  head.append(filter, actions);
  const list = t("div", "chg-repos-list"); list.setAttribute("role", "listbox"); list.setAttribute("aria-label", "Repositories"); list.id = "chg-repos-" + Math.random().toString(36).slice(2, 8);
  // The filter drives the listbox (aria-activedescendant), as the Files dock's search field does.
  filter.setAttribute("role", "combobox"); filter.setAttribute("aria-controls", list.id); filter.setAttribute("aria-autocomplete", "list");
  filter.setAttribute("aria-expanded", "false");
  const note = t("div", "chg-repos-note"); note.setAttribute("role", "status");
  el.append(head, list, note);

  let data = null, loading = false, error = "", current = "", active = -1, shown = [], canReset = false;

  function draw() {
    list.replaceChildren();
    shown = data ? data.repos.filter((repo) => matches(repo, filter.value)) : [];
    if (active >= shown.length) active = shown.length - 1;
    if (active < 0 && shown.length) { const at = shown.findIndex((repo) => repo.id === current); active = at >= 0 ? at : 0; }
    shown.forEach((repo, index) => {
      const row = t("button", "chg-repo-row" + (repo.id === current ? " current" : "") + (index === active ? " active" : ""));
      row.type = "button"; row.tabIndex = -1; row.setAttribute("role", "option"); row.id = list.id + "-" + index;
      row.setAttribute("aria-selected", String(repo.id === current)); row.dataset.id = repo.id; row.title = repo.path;
      const top = t("span", "chg-repo-top");
      top.append(t("b", "chg-repo-name", repo.name));
      if (repo.branch) top.append(t("span", "chg-repo-branch", repo.branch));
      for (const tag of [KIND[repo.kind], WHERE[repo.where]]) if (tag) top.append(t("span", "chg-repo-tag", tag));
      row.append(top, t("span", "chg-repo-path", repo.rel && repo.rel !== "." ? repo.rel : repo.path));
      row.addEventListener("click", () => options.onPick(repo));
      list.append(row);
    });
    if (shown.length && active >= 0) filter.setAttribute("aria-activedescendant", list.id + "-" + active);
    else filter.removeAttribute("aria-activedescendant");
    filter.setAttribute("aria-expanded", String(shown.length > 0));
    const parts = [];
    if (loading) parts.push("Looking for repositories…");
    else if (error) parts.push("Couldn’t look for repositories: " + error);
    else if (data) {
      parts.push(shown.length ? shown.length + (shown.length === 1 ? " repository" : " repositories") : (data.repos.length ? "No repository matches." : "No repositories found."));
      if (data.root) parts.push("in " + data.root);
      if (data.partial) parts.push("The search stopped at its limits, so some may be missing. Browse to a narrower folder.");
    }
    note.textContent = parts.join(" · ");
    reset.hidden = !canReset;
    rescan.disabled = loading;
  }
  function move(step) {
    if (!shown.length) return;
    active = (active + step + shown.length) % shown.length;
    draw();
    const row = list.children[active];
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  }

  filter.addEventListener("input", () => { active = -1; draw(); });
  el.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); options.onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
    else if (event.key === "Enter" && event.target === filter && shown[active]) { event.preventDefault(); options.onPick(shown[active]); }
  });
  browse.addEventListener("click", () => options.onBrowse());
  rescan.addEventListener("click", () => options.onRescan());
  reset.addEventListener("click", () => options.onReset());
  close.addEventListener("click", () => options.onClose());

  return {
    el, filter, closeButton: close,
    // state: { data, loading, error, current, canReset }
    set(state) {
      if ("data" in state) data = state.data;
      if ("loading" in state) loading = state.loading;
      if ("error" in state) error = state.error;
      if ("current" in state) current = state.current;
      if ("canReset" in state) canReset = state.canReset;
      draw();
    },
    // Inline (the "not a repository" body) has no Close button; the popover form has one on phones only (CSS).
    inline(on) { el.classList.toggle("inline", on); close.hidden = on; },
    focus() { filter.focus(); },
    clearFilter() { filter.value = ""; active = -1; draw(); },
  };
}
