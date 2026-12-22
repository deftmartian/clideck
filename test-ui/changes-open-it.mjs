// IT: `clideck changes` in the browser. The engine's changes.open event (store.js) reaches fork-changes-view.js, which
// opens the live or pinned Changes tab through the real content dock and tab groups: without taking the keyboard
// from the terminal, beside it only for a new tab asked for with --split (and never when this browser chose tabs), a
// request kept until a lazily built view exists, and nothing written to localStorage on the agent's behalf.
import { installFakeDom } from "./fakedom.mjs";
const dom = installFakeDom();
const mk = (tag, id, parent = document.body) => { const el = document.createElement(tag); el.id = id; parent.appendChild(el); return el; };
mk("div", "rp");
const paneTabs = mk("div", "pane-tabs"), paneBody = mk("div", "pane-body");
const termPanel = mk("div", "term-panel", paneBody); const termEl = mk("div", "term", termPanel);
paneBody._rect = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
globalThis.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0" });
globalThis.location = { href: "http://localhost/", host: "localhost" };
// A ResizeObserver the test fires by hand: in a browser it fires when an element gets a layout size (shown).
const observers = [];
globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; this.els = []; observers.push(this); } observe(el) { this.els.push(el); } disconnect() { this.els = []; } };
const resized = (el) => { for (const o of observers) if (o.els.includes(el)) o.cb([{ target: el }]); };

const REPO = "0123456789abcdef", REPO2 = "fedcba9876543210";
const FROM = "a".repeat(40), TO = "b".repeat(40), TO2 = "c".repeat(40);
const sent = [];
let fileFail = "";   // an error code every file request answers with (a pinned id gone after an engine restart)
const meta = (path) => ({ path, status: "M", additions: 1, deletions: 1, flags: { committed: true }, sig: "s-" + path });
globalThis.fetch = async (url) => {
  const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop(); const p = Object.fromEntries(u.searchParams);
  sent.push(route + "?" + u.searchParams.toString());
  const reply = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
  if (route === "file" && fileFail) return { ok: false, status: 404, json: async () => ({ ok: false, error: fileFail, message: "Unknown repository." }) };
  if (route === "info") return reply({ ok: true, repoKey: "k-" + (p.repo || "home"), root: "/w", repo: { id: p.repo || "", path: "/w", name: "w" }, branch: "main", selected: "wt1", worktrees: [{ id: "wt1", name: "w", branch: "main", home: true }], defaultScope: "uncommitted", bases: ["main"] });
  if (route === "summary") {
    // fourteen files: the view opens the first twelve by itself, so only --file opens m13.js
    const files = [meta("a.js"), meta("b.js"), ...Array.from({ length: 12 }, (_, i) => meta(`m${String(i + 2).padStart(2, "0")}.js`))];
    return reply({ ok: true, scope: p.scope, branch: "main", base: { label: "main" }, files, truncated: 0, totals: { files: files.length, additions: files.length, deletions: files.length }, revision: "r" + p.scope + (p.to || "") + (p.repo || ""), ...(p.scope === "pinned" && { pinned: { from: p.from, to: p.to } }) });
  }
  return reply({ ok: true, ...meta(p.path), kind: "binary" });
};

const { store } = await import("../public/js/store.js");
const dock = await import("../public/js/ui/content-dock.js");
const view = await import("../public/js/fork-changes-view.js");
view.__setMergeBundleLoader(async () => { throw new Error("no bundle in the fake DOM"); });
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

for (const [id, pid] of [["S", 1], ["S2", 2], ["S3", 3]]) store.applyEvent({ type: "session.created", sessionId: id, provider: "shell", cwd: "/w", live: true, pid });
store.select("S"); dock.initContentDock(); view.initChangesView();

const LIVE = "workspace:$core/changes", PINNED = "workspace:$core/changes-pinned";
const strips = () => paneBody._childList.filter((n) => n._cls.has("cd-group-strip"));
const tabsOf = (strip) => strip._childList.filter((n) => n._cls.has("cd-tab")).map((t) => (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId));
const onOf = (strip) => { const t = strip._childList.find((n) => n._cls.has("cd-tab") && n._cls.has("on")); return t ? (t._cls.has("cd-tab-term") ? "T" : t.dataset.itemId) : null; };
const layout = () => (strips().length ? strips().map((s) => tabsOf(s).join(",")).join(" | ") : tabsOf(paneTabs).join(","));
const views = () => paneBody._childList.filter((n) => n._cls && n._cls.has("chg-root") && !n.hidden);   // other sessions' views stay mounted, parked
const open = (sessionId, request) => store.applyEvent({ type: "changes.open", sessionId, request });
const stored = () => JSON.stringify(localStorage._s);
const sentWith = (needle) => sent.filter((r) => r.includes(needle));

// ── a live open: the tab shows, the keyboard stays in the terminal, the request rides on the first requests ──
termEl.focus();
open("S", { mode: "live", repo: REPO, repoName: "w", repoPath: "/w", scope: "staged", file: "m13.js" });
await tick(40);
ok("a live open adds the Changes tab and shows it", layout() === "T," + LIVE && onOf(paneTabs) === LIVE);
ok("it does not take the keyboard from the terminal", document.activeElement === termEl);
ok("the built view used the agent's repository and scope", sentWith("repo=" + REPO).some((r) => /^summary\?.*scope=staged/.test(r)));
const liveRoot = views()[0];
ok("--file opened that file (past the twelve the view opens by itself)", !!liveRoot && !liveRoot._changes.sections.get("m12.js").card.isOpen() && liveRoot._changes.sections.get("m13.js").card.isOpen() && liveRoot._changes.state.jump === "");
ok("the agent's repository is not stored as the user's pick", !stored().includes(REPO) && !/clideck\.changesRepo/.test(stored()));

// ── a pinned open with --split: a new tab, beside the terminal ──
termEl.focus();
open("S", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO, label: "Commit bbbbbbb", split: true });
await tick(40);
ok("a new pinned tab asked with --split opens in a group beside the terminal", strips().length === 2 && tabsOf(strips()[0]).join() === "T," + LIVE && tabsOf(strips()[1]).join() === PINNED);
ok("it is the pinned view, with its pair", views().some((v) => v.classList.contains("pinned") && v._changes.state.pinned && v._changes.state.pinned.to === TO));
ok("the keyboard is still in the terminal", document.activeElement === termEl);
const pinnedRoot = views().find((v) => v.classList.contains("pinned"));
const liveRequests = sentWith("scope=staged").length;

// ── a second pinned open replaces it in place; the live tab is left alone ──
const layoutBefore = layout();
open("S", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO2, label: "Range a..c", split: true });
await tick(40);
ok("a second pinned open reuses the tab and its group (--split only places a new tab)", layout() === layoutBefore && views().filter((v) => v.classList.contains("pinned")).length === 1);
ok("its content is replaced in the same view", views().find((v) => v.classList.contains("pinned")) === pinnedRoot && pinnedRoot._changes.state.pinned.to === TO2 && sent.some((r) => /^summary\?/.test(r) && r.includes("to=" + TO2)));
ok("the live tab is not touched by a pinned open", sentWith("scope=staged").length === liveRequests && liveRoot._changes.state.scope === "staged");

// ── --split on a live tab that already has a group: it stays put ──
open("S", { mode: "live", repo: REPO, repoName: "w", repoPath: "/w", scope: "unstaged", split: true });
await tick(40);
ok("--split on an existing live tab keeps it where it is, and applies the request", layout() === layoutBefore && liveRoot._changes.state.scope === "unstaged");
ok("nothing the agent asked was stored", !stored().includes(REPO) && !/clideck\.changesBase/.test(stored()));

// ── this browser chose "As a tab": --split is ignored ──
localStorage.setItem("clideck.previewPlacement", "tab");
store.select("S2"); await tick(10);
open("S2", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO, split: true });
await tick(40);
ok("with tabs chosen, --split opens the pinned tab over the terminal, not beside it", strips().length === 0 && layout() === "T," + PINNED && onOf(paneTabs) === PINNED);
localStorage.removeItem("clideck.previewPlacement");

// ── a session in the background: the request waits for its view ──
sent.length = 0;
open("S3", { mode: "live", repo: REPO2, repoName: "w", repoPath: "/w", scope: "staged" });
await tick(20);
ok("an open for a session not on screen builds nothing yet", sentWith("repo=" + REPO2).length === 0);
store.select("S3"); await tick(20);
// a session switch fronts the terminal (as for `clideck show`); the tab waits, its request with it
ok("switching to that session shows its terminal and the waiting tab", layout() === "T," + LIVE && onOf(paneTabs) === "T" && sentWith("repo=" + REPO2).length === 0);
paneTabs._childList.find((t) => t.dataset && t.dataset.itemId === LIVE)._fire("click"); await tick(40);
ok("when its view is built it takes the waiting request", sentWith("repo=" + REPO2).some((r) => /^summary\?.*scope=staged/.test(r)));

// ── M1: --file for a view that is mounted but off screen (its session in the background) waits until it shows ──
{
  store.select("S2"); await tick(20);
  const hidden = () => !liveRoot.isConnected || liveRoot.hidden || (liveRoot.parentNode && liveRoot.parentNode.hidden);
  const fakeDomFire = (type) => { (window._on && window._on[type] || []).forEach((fn) => fn({})); dom.docFire && dom.docFire("visibilitychange", {}); };
  ok("(setup) S's Changes view is mounted but not on screen", hidden() && !!liveRoot._changes);
  open("S", { mode: "live", repo: REPO2, repoName: "w2", repoPath: "/w2", scope: "unstaged", file: "m13.js" });
  await tick(40);
  ok("the mounted view took the request and listed the files", liveRoot._changes.state.scope === "unstaged" && liveRoot._changes.sections.has("m13.js") && sentWith("repo=" + REPO2).some((r) => /^summary\?.*scope=unstaged/.test(r)));
  ok("while off screen the jump is kept, not spent", liveRoot._changes.state.jump === "m13.js" && !liveRoot._changes.sections.get("m13.js").card.isOpen());
  resized(liveRoot); fakeDomFire("focus"); await tick(5);
  ok("a resize or a returning window while still off screen does not spend it", liveRoot._changes.state.jump === "m13.js");
  store.select("S"); await tick(20);
  if (onOf(paneTabs) !== LIVE && onOf(strips()[0] || paneTabs) !== LIVE) { const tab = [...paneTabs._childList, ...strips().flatMap((s) => s._childList)].find((t) => t.dataset && t.dataset.itemId === LIVE); if (tab) tab._fire("click"); }
  await tick(20);
  ok("(setup) the view is on screen again", !hidden());
  resized(liveRoot); await tick(10);
  ok("once on screen (its ResizeObserver fires) the jump is taken: the file is open", liveRoot._changes.state.jump === "" && liveRoot._changes.sections.get("m13.js").card.isOpen() && liveRoot._changes.sections.get("m13.js").userOpen === true);
}

// ── M2: an agent's request waiting for a tab the user closed is not adopted by the user's own open later ──
{
  store.applyEvent({ type: "session.created", sessionId: "S4", provider: "shell", cwd: "/w", live: true, pid: 4 });
  store.applyEvent({ type: "session.created", sessionId: "S5", provider: "shell", cwd: "/w", live: true, pid: 5 });
  await tick(5);
  const REPO3 = "00112233445566ff";
  const { resolveImmediateActions, runAction } = await import("../public/js/ui/action-registry.js");
  const gitChanges = (sessionId) => runAction(resolveImmediateActions("terminal.header", {}).find((a) => a.pluginId === "fork-changes" && a.id === "open"), { session: { id: sessionId } });
  // S4: background open -> the user closes the unbuilt tab -> later clicks "Git changes"
  sent.length = 0;
  open("S4", { mode: "live", repo: REPO3, repoName: "w3", repoPath: "/w3", scope: "unstaged", file: "m13.js" });
  store.select("S4"); await tick(20);
  ok("(setup) the agent's tab waits unbuilt in S4", layout() === "T," + LIVE && sentWith("repo=" + REPO3).length === 0);
  dock.closeDocument("S4", LIVE); await tick(10);
  ok("(setup) the user closed it", layout() !== "T," + LIVE);
  await gitChanges("S4"); await tick(40);
  const s4 = views().find((v) => !v.classList.contains("pinned") && v !== liveRoot);
  ok("the user's own open of S4 starts from the user's defaults, not the dismissed agent request", !!s4 && sentWith("repo=" + REPO3).length === 0 && sent.some((r) => /^summary\?.*scope=uncommitted/.test(r)) && !sent.some((r) => /scope=unstaged/.test(r)));
  ok("…and no stale --file jump rides along", s4._changes.state.jump === "" && s4._changes.state.agentPick === false);
  // S5: background open, the tab still there unbuilt, and the user opens "Git changes" themselves
  sent.length = 0;
  open("S5", { mode: "live", repo: REPO3, repoName: "w3", repoPath: "/w3", scope: "staged" });
  store.select("S5"); await tick(20);
  await gitChanges("S5"); await tick(40);
  ok("a manual open drops an agent request that is still waiting", sentWith("repo=" + REPO3).length === 0 && sent.some((r) => /^summary\?.*scope=uncommitted/.test(r)));
  // S6: background open -> the user closes the unbuilt tab -> the tab comes back by a layout restore, not the user's
  // action: closing it is what dropped the request
  store.applyEvent({ type: "session.created", sessionId: "S6", provider: "shell", cwd: "/w", live: true, pid: 6 });
  await tick(5); sent.length = 0;
  open("S6", { mode: "live", repo: REPO3, repoName: "w3", repoPath: "/w3", scope: "unstaged" });
  store.select("S6"); await tick(20);
  dock.closeDocument("S6", LIVE); await tick(10);
  localStorage.setItem("clideck.groups.v1:S6", JSON.stringify({ term: 0, groups: [{ tabs: ["terminal"], active: "terminal" }, { tabs: [LIVE], active: LIVE }] }));
  const { restoreTabs } = await import("../public/js/groups/storage.js");
  restoreTabs("S6"); await tick(20);
  const restored = [...paneTabs._childList, ...strips().flatMap((s) => s._childList)].find((t) => t.dataset && t.dataset.itemId === LIVE);
  if (restored) restored._fire("click");
  await tick(40);
  ok("a closed tab's waiting request is gone: a restored tab starts from the user's defaults", !!restored && sent.some((r) => /^summary\?.*scope=uncommitted/.test(r)) && sentWith("repo=" + REPO3).length === 0);
  localStorage.removeItem("clideck.groups.v1:S6");
  store.select("S"); await tick(20);
}

// ── tab placement: --split is for CliDeck's own workspace tabs only, never on a replay or a one-group pane ──
{
  const { placeTab } = await import("../public/js/groups/placement.js");
  const { newEntry } = await import("../public/js/fork-groups.js");
  const fresh = () => newEntry("X");
  const workspace = (extra = {}) => ({ id: "workspace:$core/changes", workspace: true, pluginId: "$core", workspaceDef: { id: "changes" }, options: { split: true }, ...extra });
  const place = (item, ev, cap) => { const entry = fresh(); entry.items.push(item); placeTab(entry, item, ev, cap); return [entry.groups.length, item.group]; };
  ok("placement: a new $core workspace tab asked with split goes beside the terminal", place(workspace(), {}, 2).join() === "2,1");
  ok("placement: …not on a replay", place(workspace(), { replay: true }, 2).join() === "1,0");
  ok("placement: …not when the pane has room for one group", place(workspace(), {}, 1).join() === "1,0");
  ok("placement: …not without split", place(workspace({ options: {} }), {}, 2).join() === "1,0");
  ok("placement: a plugin's workspace tab cannot ask for a split", place(workspace({ id: "workspace:acme/w", pluginId: "acme" }), {}, 2).join() === "1,0");
  const show = (extra = {}) => ({ id: "c1", kind: "markdown", reportErrors: true, ...extra });
  ok("placement: an agent show with --split still splits", place(show(), { split: true }, 2).join() === "2,1");
  ok("placement: …but not on a replay or with room for one", place(show(), { split: true, replay: true }, 2).join() === "1,0" && place(show(), { split: true }, 1).join() === "1,0");
  // an already placed document asked again with --split moves beside the terminal; an already placed workspace stays
  const moved = fresh(), doc = show(); moved.items.push(doc); doc.group = 0;
  placeTab(moved, doc, { split: true }, 2);
  ok("placement: a placed agent document asked with --split moves beside the terminal", moved.groups.length === 2 && doc.group === 1);
  const kept = fresh(), ws = workspace(); kept.items.push(ws); ws.group = 0;
  placeTab(kept, ws, {}, 2);
  const keptReplay = fresh(), doc2 = show(); keptReplay.items.push(doc2); doc2.group = 0;
  placeTab(keptReplay, doc2, { split: true, replay: true }, 2);
  ok("placement: a placed workspace tab keeps its group; a replayed document too", kept.groups.length === 1 && ws.group === 0 && keptReplay.groups.length === 1 && doc2.group === 0);
}

// ── L7: `focus: false` (leave the focused group alone) and `split` are for CliDeck's own workspaces only ──
{
  // S has two groups: [terminal, Changes] | [Pinned changes]. Put a plugin's workspace in the second, focus the first.
  const build = () => document.createElement("div");
  const focusedStrip = () => strips().findIndex((s) => s._cls.has("focused"));
  const tabIn = (id) => strips().flatMap((s) => s._childList).find((t) => t.dataset && t.dataset.itemId === id);
  tabIn(PINNED)._fire("click"); await tick(10);
  dock.openWorkspaceTab("acme", { id: "probe", title: "Probe", build }, { sessionId: "S" }); await tick(10);
  strips()[0]._childList.find((t) => t._cls && t._cls.has("cd-tab-term"))._fire("click"); await tick(10);
  ok("(setup) the plugin's tab sits in the second group and the first is focused", strips().length === 2 && tabsOf(strips()[1]).includes("workspace:acme/probe") && focusedStrip() === 0);
  open("S", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO, label: "again" }); await tick(20);
  ok("focus: false on CliDeck's own tab (an agent's open) leaves the focused group alone", focusedStrip() === 0);
  dock.openWorkspaceTab("acme", { id: "probe", title: "Probe", build }, { sessionId: "S", focus: false }); await tick(20);
  ok("focus: false from a plugin is ignored: its group is focused as for any open", focusedStrip() === 1);
  // a plugin's new workspace asked with split, on a one-group pane, opens as a tab
  store.select("S3"); await tick(20);
  dock.openWorkspaceTab("acme", { id: "probe2", title: "Probe 2", build }, { sessionId: "S3", split: true }); await tick(20);
  ok("split from a plugin is ignored: its workspace opens as a tab, not beside the terminal", strips().length === 0 && layout().includes("workspace:acme/probe2"));
  store.select("S"); await tick(20);
}

// ── L6: the pinned tab never polls, so an off-screen --file jump is taken only when the view shows: a returning window
// or visible page (onVisible), or its ResizeObserver (measure). Then a per-file bad_repo there is "expired", no Retry. ──
{
  const TO3 = "d".repeat(40), TO4 = "e".repeat(40);
  const tabIn = (id) => [...paneTabs._childList, ...strips().flatMap((s) => s._childList)].find((t) => t.dataset && t.dataset.itemId === id);
  const offscreen = (root) => !root.isConnected || root.hidden || (root.parentNode && root.parentNode.hidden);
  const showPinned = async () => { store.select("S"); await tick(20); const tab = tabIn(PINNED); if (tab) tab._fire("click"); await tick(20); };
  await showPinned();   // a hidden body of a session shown again is not re-attached until its tab is
  const root = views().find((v) => v.classList.contains("pinned"));
  const m13 = () => root._changes.sections.get("m13.js");
  // onVisible
  store.select("S2"); await tick(20);
  ok("(setup) S's pinned view is mounted but off screen", !!root && offscreen(root));
  open("S", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO3, label: "Commit ddddddd", file: "m13.js" });
  await tick(40);
  ok("pinned: the mounted view took the request and listed it, keeping the jump", root._changes.state.pinned.to === TO3 && !!m13() && root._changes.state.jump === "m13.js" && !m13().card.isOpen());
  resized(root); dom.winFire("focus"); await tick(5);
  ok("pinned: while off screen a resize or a returning window does not spend it", root._changes.state.jump === "m13.js");
  await showPinned();
  ok("(setup) the pinned view is on screen, its jump still waiting", !offscreen(root) && root._changes.state.jump === "m13.js");
  dom.winFire("focus"); await tick(10);
  ok("pinned: on screen, a returning window takes the jump (onVisible): the file is open", root._changes.state.jump === "" && m13().card.isOpen() && m13().userOpen === true);
  // measure()
  store.select("S2"); await tick(20);
  open("S", { mode: "pinned", repo: REPO, repoName: "w", repoPath: "/w", from: FROM, to: TO4, label: "Commit eeeeeee", file: "m13.js" });
  await tick(40);
  ok("(setup) a second pinned request off screen waits too", root._changes.state.pinned.to === TO4 && root._changes.state.jump === "m13.js" && !m13().card.isOpen());
  await showPinned();
  resized(root); await tick(10);
  ok("pinned: on screen, its ResizeObserver (measure) takes the jump", root._changes.state.jump === "" && m13().card.isOpen());
  // a per-file bad_repo in the pinned tab
  fileFail = "bad_repo";
  const before = sent.length;
  root._changes.goToFile("m12.js"); await tick(20);
  const body = root._changes.sections.get("m12.js").card.body;
  ok("pinned: a file whose repository id is gone says the diff expired", /pinned diff has expired; run `clideck changes` again/.test(body.textContent));
  ok("pinned: …with no Retry that could never succeed, and no repository rescan", !body.querySelector(".chg-retry") && !sent.slice(before).some((r) => /^repos\?/.test(r)));
  fileFail = "";
}

// ── refusals ──
const count = sent.length;
open("S", { mode: "pinned", repo: REPO, from: "HEAD", to: TO });
open("S", { mode: "live", repo: "not-hex" });
open("nobody", { mode: "live", repo: REPO });
await tick(20);
ok("a malformed request or an unknown session opens and asks nothing", sent.length === count);

const failed = checks.filter(([, pass]) => !pass);
console.log(failed.length ? `✗ ${failed.length} failed` : `✓ ${checks.length} passed, 0 failed`);
process.exit(failed.length ? 1 : 0);
