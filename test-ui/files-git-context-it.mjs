// IT — git branch / worktree context for the Files dock (public/js/files-dock/git.js, fork-files-dock.js) and open
// file tabs (public/js/fork-git-tabs.js, fork-groups.js, fork-code-view.js). Fake DOM; /api/files and /api/files/git
// are stand-ins.
import { installFakeDom, installFakeWs, bubbleFire } from "./fakedom.mjs";
installFakeDom();
const ws = installFakeWs();
globalThis.location = { href: "http://localhost/", host: "localhost" };
const mk = (tag, cls, parent = document.body) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; };
mk("div", "main");
const head = mk("div", "th-actions"); mk("button", "", head).id = "th-history";

const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const waitFor = async (pred, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return !!pred();
};

// ── Part 1: pure files-dock/git helpers ──
const gitDock = await import("../public/js/files-dock/git.js");
const { signature } = await import("../public/js/files-dock/icons.js");

{
  const alpha = { root: "/home/u/Repos/alpha", name: "alpha", kind: "repo", branch: "main", detached: false, of: null };
  const betaWt = { root: "/home/u/Repos/beta-wt", name: "beta-wt", kind: "worktree", branch: "feat/x", detached: false, of: "beta" };
  const det = { root: "/home/u/Repos/det", name: "det", kind: "repo", branch: "1a2b3c4", detached: true, of: null };

  ok("labels: normal, detached, worktree", gitDock.branchLabel(alpha) === "main" && gitDock.branchLabel(det) === "@1a2b3c4" && gitDock.worktreeLabel(betaWt) === "wt of beta" && gitDock.worktreeLabel(alpha) === "");

  const state = { git: new Map(), gitSelf: undefined, rows: new Map(), items: [], list: [] };
  const firstChange = gitDock.mergeGit(state, {
    ok: true, partial: false,
    dirs: { "/home/u/Repos": { self: null, children: { [alpha.root]: alpha, [betaWt.root]: betaWt } } },
  }, ["/home/u/Repos"], "/home/u/Repos");
  ok("mergeGit: populates children and reports change", firstChange && state.git.size === 2 && state.gitSelf === null);

  // Partial reply omits beta-wt: must NOT remove it (zero flapping).
  const partialChange = gitDock.mergeGit(state, {
    ok: true, partial: true,
    dirs: { "/home/u/Repos": { self: null, children: { [alpha.root]: alpha } } },
  }, ["/home/u/Repos"], "/home/u/Repos");
  ok("mergeGit: partial reply keeps omitted repos without flapping", !partialChange && state.git.has(betaWt.root));

  // Complete reply omits beta-wt: removes it cleanly.
  const removed = gitDock.mergeGit(state, {
    ok: true, partial: false,
    dirs: { "/home/u/Repos": { self: null, children: { [alpha.root]: alpha } } },
  }, ["/home/u/Repos"], "/home/u/Repos");
  ok("mergeGit: complete reply drops deleted repo", removed && !state.git.has(betaWt.root) && state.git.has(alpha.root));

  // Sticky strip climbs row.up to enclosing repo, falls back to gitSelf, and clicks to reveal.
  const rows = [
    { path: "/home/u/notes", up: null, i: 0 },
    { path: alpha.root, up: null, i: 1 },
    { path: alpha.root + "/src", up: alpha.root, i: 2 },
    { path: alpha.root + "/src/a.js", up: alpha.root + "/src", i: 3 },
  ];
  state.items = rows;
  state.rows = new Map(rows.map((r) => [r.path, r]));
  ok("contextFor: climbs nested file to repo root", gitDock.contextFor(state, rows[3])?.root === alpha.root);
  ok("contextFor: non-repo row at ~ returns null", gitDock.contextFor(state, rows[0]) === null);
  ok("firstVisibleRow: picks scrolled row", gitDock.firstVisibleRow(state, 54, 26)?.path === alpha.root + "/src");

  let revealed = null;
  const strip = gitDock.createGitStrip((info) => { revealed = info.root; });
  gitDock.paintGitStrip(strip, { shown: true, info: alpha, canReveal: true });
  ok("strip: paints repo + branch and reveals on click", !strip.hidden && strip._repo.textContent === "alpha" && strip._branch.textContent === "main" && strip._wt.hidden);
  bubbleFire(strip, "click");
  ok("strip: click invokes reveal callback", revealed === alpha.root);
  gitDock.paintGitStrip(strip, { shown: true, info: null, canReveal: false });
  ok("strip: stays shown (reserved height) and blank over non-repo rows", !strip.hidden && strip.classList.contains("is-blank") && strip.getAttribute("aria-disabled") === "true");
  revealed = null; bubbleFire(strip, "click");
  ok("strip: disabled blank strip ignores click", revealed === null);

  // Listing signature is untouched by git decoration on the state.
  const entries = [{ name: "alpha", kind: "directory", symlink: false, size: 0, modified: null }];
  const sigBefore = signature(entries);
  gitDock.mergeGit(state, { ok: true, partial: false, dirs: { "/home/u/Repos": { self: null, children: { [alpha.root]: alpha } } } }, ["/home/u/Repos"], "/home/u/Repos");
  ok("signature: unaffected by git context merge", signature(entries) === sigBefore && !("git" in entries[0]));

  // serializeGitFetch: rejecting fn rejects caller cleanly, releases queue for next call, and emits no unhandledRejection.
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  let caughtErr = null;
  try { await gitDock.serializeGitFetch("Q1", async () => { throw new Error("offline"); }); } catch (e) { caughtErr = e; }
  const afterReject = await gitDock.serializeGitFetch("Q1", async () => "recovered");
  await tick(4);
  process.off("unhandledRejection", onUnhandled);
  ok("serializeGitFetch: rejection propagates, releases queue, zero unhandledRejection", caughtErr?.message === "offline" && afterReject === "recovered" && unhandled.length === 0);

  // gitDirs: uses resolved dir.base for symlinked expanded folders and enforces 40-dir cap nearest firstIndex.
  const symState = {
    list: [
      { path: "/home/u/link-repos", open: true, i: 0 },
      ...Array.from({ length: 45 }, (_, k) => ({ path: `/home/u/d${k}`, open: true, i: k + 1 })),
    ],
    dirs: new Map([["/home/u/link-repos", { base: "/mnt/real/repos" }]]),
  };
  const askedDirs = gitDock.gitDirs(symState, "/home/u", 0);
  ok("gitDirs: resolves symlinked dir.base and caps at 40", askedDirs.length === 40 && askedDirs[0] === "/home/u" && askedDirs[1] === "/mnt/real/repos" && !askedDirs.includes("/home/u/link-repos"));

  // knowsAnyRepo: hides strip when no known repo is in the expanded rows (e.g. ~/Repos collapsed).
  ok("knowsAnyRepo: true while repo row is in state.rows", gitDock.knowsAnyRepo(state) === true);
  state.rows = new Map([["/home/u/notes", { path: "/home/u/notes", up: null, i: 0 }]]);
  ok("knowsAnyRepo: false once repo rows collapse out of state.rows", gitDock.knowsAnyRepo(state) === false);

  // 404 handling: unknown_session does NOT disable git context; plain 404 (old engine) DOES.
  gitDock.resetGitAvailability();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: "unknown_session" }) });
  await gitDock.syncGit({ sid: "S1", git: new Map(), gitSelf: undefined, list: [] }, { rootBase: () => "/home/u", isLive: () => true, changed: () => {} });
  ok("syncGit: 404 unknown_session keeps git context enabled", gitDock.gitAvailable() === true);
  // 503 latch resets on a fresh syncGit call (after two consecutive 503s).
  let busyAttempts = 0;
  globalThis.fetch = async () => { busyAttempts++; return { ok: false, status: 503, json: async () => ({ ok: false, error: "busy" }) }; };
  const busyState = { sid: "S503", git: new Map(), gitSelf: undefined, list: [] };
  await gitDock.syncGit(busyState, { rootBase: () => "/home/u", isLive: () => true, changed: () => {} });
  await waitFor(() => busyAttempts >= 2, 800);
  const afterFirst = busyAttempts;
  await gitDock.syncGit(busyState, { rootBase: () => "/home/u", isLive: () => true, changed: () => {} });
  await waitFor(() => busyAttempts >= afterFirst + 2, 800);
  ok("syncGit: fresh call resets 503 retry latch", afterFirst === 2 && busyAttempts === 4);
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => { throw new Error("html"); } });
  await gitDock.syncGit({ sid: "S1", git: new Map(), gitSelf: undefined, list: [] }, { rootBase: () => "/home/u", isLive: () => true, changed: () => {} });
  ok("syncGit: plain 404 (old engine) disables further git requests", gitDock.gitAvailable() === false);
  gitDock.resetGitAvailability();
  globalThis.fetch = realFetch;
}

// ── Part 2: Files dock live wiring + narrow-width glyph class ──
{
  const disk = {
    "/home/u": [{ name: "Repos", kind: "directory" }, { name: "notes.txt", kind: "file", size: 5 }],
    "/home/u/Repos": [{ name: "alpha", kind: "directory" }, { name: "beta-wt", kind: "directory" }],
    "/home/u/Repos/alpha": [{ name: "a.js", kind: "file", size: 4 }],
  };
  let gitReply = {
    ok: true, partial: false,
    dirs: {
      "/home/u": { self: null, children: {} },
      "/home/u/Repos": {
        self: null,
        children: {
          "/home/u/Repos/alpha": { root: "/home/u/Repos/alpha", name: "alpha", kind: "repo", branch: "main", detached: false, of: null },
          "/home/u/Repos/beta-wt": { root: "/home/u/Repos/beta-wt", name: "beta-wt", kind: "worktree", branch: "feat/y", detached: false, of: "beta" },
        },
      },
      "/home/u/Repos/alpha": { self: { root: "/home/u/Repos/alpha", name: "alpha", kind: "repo", branch: "main", detached: false, of: null }, children: {} },
    },
  };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  globalThis.fetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    if (String(url) === "/api/files") return reply(200, { ok: true, path: body.path, parent: "/", truncated: false, entries: disk[body.path] || [] });
    if (String(url) === "/api/files/git") return reply(200, gitReply);
    return reply(404, {});
  };
  localStorage.setItem("clideck.filesDock.open", "1");
  localStorage.setItem("clideck.filesDock.width", "280");
  const { store } = await import("../public/js/store.js");
  const { initFilesDock } = await import("../public/js/fork-files-dock.js");
  store.applyEvent({ type: "session.created", sessionId: "H1", provider: "shell", name: "Home", cwd: "/home/u", live: true, pid: 1 });
  store.setConnected(true);
  initFilesDock(); await tick(20);
  const dockRoot = document.getElementById("files-dock");
  const strip = dockRoot.querySelector(".fdock-git-strip");
  ok("dock: strip hidden when no repos are known yet at ~", strip.hidden === true);
  // Expand ~/Repos
  const reposRow = dockRoot.querySelector('.fdock-row[data-path="/home/u/Repos"]');
  bubbleFire(reposRow, "click"); await tick(25);
  ok("dock: strip appears once Repos reveals repos", strip.hidden === false);
  const alphaRow = dockRoot.querySelector('.fdock-row[data-path="/home/u/Repos/alpha"]');
  const wtRow = dockRoot.querySelector('.fdock-row[data-path="/home/u/Repos/beta-wt"]');
  ok("dock: repo-root rows show quiet branch + wt markers", alphaRow?.querySelector(".fdock-git-text")?.textContent === "main" && wtRow?.querySelector(".fdock-git-text")?.textContent === "feat/y · wt");
  const noteRow = dockRoot.querySelector('.fdock-row[data-path="/home/u/notes.txt"]');
  ok("dock: non-repo rows keep zero extra git DOM", !noteRow?.querySelector(".fdock-git"));
  // Collapsing ~/Repos hides the strip cleanly (no stale blank 22 px strip left behind)
  bubbleFire(reposRow, "click"); await tick(15);
  ok("dock: collapsing ~/Repos hides the strip when no repos remain visible", strip.hidden === true);
  // Narrow width (< 240 px) collapses row marker text to glyph via class
  ok("dock: 280 px does not set narrow-git", !dockRoot.classList.contains("fdock-narrow-git"));
  const handle = dockRoot.querySelector(".fdock-handle");
  bubbleFire(handle, "keydown", { key: "Home" });
  ok("dock: 200 px minimum sets fdock-narrow-git", dockRoot.classList.contains("fdock-narrow-git"));
}

// ── Part 3: Open file tabs (fork-git-tabs.js) ──
{
  const { store } = await import("../public/js/store.js");
  const groups = await import("../public/js/fork-groups.js");
  const gitTabs = await import("../public/js/fork-git-tabs.js");
  gitTabs.__gitTabsForTest().reset();

  const paneTabs = mk("div", "cd-tabs"); paneTabs.id = "pane-tabs";
  const paneBody = mk("div", "cd-body"); paneBody.id = "pane-body";
  const docks = new Map();
  const entry = {
    sid: "H1",
    groups: [{ id: 0, size: 1, active: "t1" }],
    termGroup: 0, focus: 0,
    items: [
      { id: "t1", name: "package.json", kind: "text", sourcePath: "/home/u/Repos/alpha/package.json", sessionId: "H1", group: 0, at: 2 },
      { id: "t2", name: "notes.txt", kind: "text", sourcePath: "/home/u/notes.txt", sessionId: "H1", group: 0, at: 1 },
    ],
  };
  docks.set("H1", entry);
  const tab1 = mk("button", "cd-tab", paneTabs); tab1.dataset.itemId = "t1"; const lbl1 = mk("span", "cd-tab-name", tab1); lbl1.textContent = "package.json";
  const tab2 = mk("button", "cd-tab", paneTabs); tab2.dataset.itemId = "t2"; const lbl2 = mk("span", "cd-tab-name", tab2); lbl2.textContent = "notes.txt";
  groups.initGroups({ tabsEl: paneTabs, bodyEl: paneBody, docks, render: () => {} });

  let gitBranch = "main";
  let gitCalls = 0, force503 = false;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) !== "/api/files/git") return { ok: false, status: 404, json: async () => ({}) };
    const body = JSON.parse(opts.body || "{}");
    if (!body.files) return { ok: true, status: 200, json: async () => ({ ok: true, partial: false, dirs: {}, files: {} }) };
    gitCalls++;
    if (force503) return { ok: false, status: 503, json: async () => ({ ok: false, error: "busy", retry: true }) };
    const files = {};
    for (const p of body.files || []) {
      files[p] = p.startsWith("/home/u/Repos/alpha/")
        ? { root: "/home/u/Repos/alpha", name: "alpha", kind: "repo", branch: gitBranch, detached: false, of: null }
        : null;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, partial: false, dirs: {}, files }) };
  };

  gitTabs.initGitTabs();
  const metaSpan = document.createElement("span");
  const unmount = gitTabs.mountGitMeta(metaSpan, entry.items[0]);
  groups.afterRender(entry);
  await waitFor(() => metaSpan.textContent === "alpha · main");
  ok("tabs: cv-meta span shows repo · branch", metaSpan.textContent === "alpha · main" && !metaSpan.hidden);
  ok("tabs: file-backed tab tooltip includes repo · branch and path", tab1.title.includes("alpha · main") && tab1.title.includes("/home/u/Repos/alpha/package.json"));
  const menuRows = groups.groupMenuItems(entry, "t1");
  ok("tabs: menu includes git caption row", menuRows.some((r) => r.caption === true && r.label === "alpha · main"));
  const menuNonRepo = groups.groupMenuItems(entry, "t2");
  ok("tabs: non-repo tab has no git caption row", !menuNonRepo.some((r) => r.caption === true));

  // Branch switch + session status update refreshes cv-meta & tooltip
  gitBranch = "feat/switched";
  store.applyEvent({ type: "status", sessionId: "H1", state: "working" });
  store.applyEvent({ type: "status", sessionId: "H1", state: "idle" });
  await waitFor(() => metaSpan.textContent === "alpha · feat/switched");
  ok("tabs: session status change refreshes branch in cv-meta and tooltip", metaSpan.textContent === "alpha · feat/switched" && tab1.title.includes("alpha · feat/switched"));

  // Replacing tab1 in place with a non-repo file clears stale git tooltip
  entry.items[0].sourcePath = "/home/u/notes.txt";
  entry.items[0].name = "notes.txt";
  groups.afterRender(entry);
  ok("tabs: replacing tab with non-repo file clears stale git tooltip", tab1.title === "notes.txt" && !tab1.title.includes("alpha"));

  // 503 busy retries are bounded (no infinite spin)
  gitCalls = 0; force503 = true;
  gitTabs.refreshGitTabs({ soon: false });
  await new Promise((r) => setTimeout(r, 1200));
  ok("tabs: 503 busy retries stop after cap (<= 3 calls, no spin)", gitCalls >= 1 && gitCalls <= 3);
  unmount();
}

const failed = checks.filter(([, pass]) => !pass);
console.log(failed.length ? `✗ ${failed.length} failed` : `✓ ${checks.length} passed, 0 failed`);
process.exit(failed.length ? 1 : 0);
