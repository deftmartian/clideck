// IT: the Changes view (public/js/fork-changes-view.js, fork-diff-ui.js) in the fake DOM. The CodeMirror merge bundle
// is a stand-in (the fake DOM cannot run CodeMirror) and the engine is a fetch stub; under test are the decisions: what
// is requested, what is drawn for each kind of file, what a refresh refetches, and what the toolbar and keys do.
import { installFakeDom } from "./fakedom.mjs";
import { waitFor } from './it-harness.mjs';
const fakeDom = installFakeDom();
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" });
const { parsePatch, buildPatchBody } = await import("../public/js/fork-diff-ui.js");
const view = await import("../public/js/fork-changes-view.js");
const { resolveImmediateActions, registerAction, __clearActionsForTest } = await import("../public/js/ui/action-registry.js");
const { LIMITS } = await import("../public/js/fork-code-view.js");
const { createRequire } = await import("node:module");
const serverLimits = createRequire(import.meta.url)("../src/fork/changes.js").LIMITS;
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

ok("the server's size thresholds are the code view's", serverLimits.chars === LIMITS.chars && serverLimits.line === LIMITS.line);

// ── the patch parser ──
{
  const patch = parsePatch(["diff --git a/q.sql b/q.sql", "index 1..2 100644", "--- a/q.sql", "+++ b/q.sql", "@@ -1,3 +1,3 @@", " keep", "--- old comment", "+-- new comment", " end", "\\ No newline at end of file",
    "diff --git a/i.png b/i.png", "Binary files a/i.png and b/i.png differ",
    "diff --git a/o.txt b/n.txt", "similarity index 95%", "rename from o.txt", "rename to n.txt",
    "diff --git a/m.sh b/m.sh", "old mode 100644", "new mode 100755"].join("\n"));
  const sql = patch[0];
  ok("a removed `-- x` line is a deletion, not a header", sql.deletions === 1 && sql.additions === 1 && sql.hunks[0].lines[1].text === "-- old comment");
  ok("`\\ No newline` belongs to the line before it", sql.hunks[0].lines[3].noEol === true && sql.hunks[0].lines.length === 4);
  ok("binary, rename and mode-only files are recognised", patch[1].binary && patch[2].status === "R" && patch[2].oldPath === "o.txt" && patch[2].similarity === 95 && patch[3].oldMode === "100644" && patch[3].newMode === "100755");
  const body = buildPatchBody(sql);
  ok("patch rows keep gutters and mark the changed words", body.querySelectorAll(".chg-p-del").length === 1 && body.querySelectorAll(".chg-p-add").length === 1 && body.querySelectorAll(".chg-word").length >= 2);
  ok("a No-newline note row follows the line", body.querySelectorAll(".chg-p-meta").length === 1);
  const two = parsePatch("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n");
  ok("plain unified patches without `diff --git` split into files", two.length === 2 && two[1].name === "y");
}

// ── the view ──
const state = { requests: [], info: null, summary: null, files: {}, fail: new Set() };
const baseInfo = (extra = {}) => ({ ok: true, repoKey: "repo1", root: "/r", branch: "feature/x", selected: "wt1", worktrees: [{ id: "wt1", name: "r", branch: "feature/x", home: true }], defaultScope: "uncommitted", bases: ["main", "dev"], ...extra });
const meta = (path, extra = {}) => ({ path, status: "M", additions: 2, deletions: 1, flags: { unstaged: true }, sig: "s-" + path, ...extra });
const summaryOf = (files, extra = {}) => ({ ok: true, scope: "uncommitted", branch: "feature/x", base: { label: "main", fallback: false }, files, truncated: 0, totals: { files: files.length, additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) }, revision: "rev-" + files.map((f) => f.sig).join(","), ...extra });
globalThis.fetch = async (url) => {
  const u = new URL(url, "http://x");
  state.requests.push(u.pathname.split("/").pop() + "?" + u.searchParams.toString());
  const route = u.pathname.split("/").pop();
  const body = route === "info" ? state.info : route === "summary" ? state.summary : (state.fail.has(u.searchParams.get("path") + ":" + (u.searchParams.get("format") || "")) ? { ok: false, error: "x", message: "boom" } : state.files[u.searchParams.get("path") + ":" + (u.searchParams.get("format") || "")] || state.files[u.searchParams.get("path")]);
  return { ok: !!body && body.ok !== false, status: 200, json: async () => body, text: async () => "" };
};
const calls = [];
const controllers = [];
const stubBundle = {
  openDiff: async (options) => {
    const c = { options, mode: options.mode, updates: [], modes: [], wraps: [], destroyed: false,
      hunkTops: () => [100, 300], update(o, n) { this.updates.push([o, n]); }, setMode(m) { this.modes.push(m); this.mode = m; }, setWrap(w) { this.wraps.push(w); }, destroy() { this.destroyed = true; } };
    const node = document.createElement("div"); node.className = "cm-editor"; options.parent.appendChild(node);
    calls.push(options); controllers.push(c); return c;
  },
  highlightSnippets: async () => null,
};
view.__setMergeBundleLoader(async () => stubBundle);

const text = (path, o, n, extra = {}) => ({ ok: true, ...meta(path), kind: "text", old: o, new: n, ...extra });
state.info = baseInfo();
state.summary = summaryOf([meta("a.js"), meta("b.png", { binary: true }), meta("big.bin", { large: true }), meta("wide.js"), meta("run.sh", { mode: ["100644", "100755"], additions: 0, deletions: 0 }), meta("new.txt", { status: "?", flags: { untracked: true } })]);
state.files = {
  "a.js": text("a.js", "one\ntwo\n", "one\nTWO\n"),
  "b.png": { ok: true, ...meta("b.png"), kind: "binary", sizes: { old: 16, new: 17 } },
  "big.bin": { ok: true, ...meta("big.bin"), kind: "card", reason: "large", sizes: { old: 6e6, new: 6.1e6 } },
  "wide.js": { ok: true, ...meta("wide.js"), kind: "patch", patch: "diff --git a/wide.js b/wide.js\n--- a/wide.js\n+++ b/wide.js\n@@ -1 +1 @@\n-var a = 1;\n+var a = 2;\n" },
  "run.sh": { ok: true, ...meta("run.sh"), kind: "identical", mode: ["100644", "100755"], eol: { old: "lf", new: "lf" } },
  "new.txt": text("new.txt", null, "hello\n", { status: "?" }),
};
const root = view.buildChanges({ id: "S" });
document.body.appendChild(root);
await tick(30);
const q = (sel) => root.querySelector(sel), qa = (sel) => root.querySelectorAll(sel);

ok("the list shows every file with a status badge", qa(".chg-row").length === 6 && qa(".chg-row .chg-badge").length === 6);
ok("the default scope for an ordinary session is Uncommitted", q('.chg-seg-btn[data-scope="uncommitted"]').classList.contains("on") && state.requests.some((r) => /^summary\?.*scope=uncommitted/.test(r)));
ok("the totals count files and lines", /6/.test(q(".chg-totals").textContent) && /\+10/.test(q(".chg-totals").textContent));
ok("untracked, staged and unstaged marks are drawn", qa(".chg-m-untracked").length >= 1 && qa(".chg-m-unstaged").length >= 1);
ok("a text file opens a merge view with both sides, unified by default", calls.some((o) => o.name === "a.js" && o.oldText === "one\ntwo\n" && o.newText === "one\nTWO\n" && o.mode === "unified"));
ok("an added file diffs against nothing", calls.some((o) => o.name === "new.txt" && o.oldText === "" && o.newText === "hello\n"));
ok("a binary file is a card, not a diff", /Binary file/.test(q('.chg-file[data-path="b.png"]').textContent) && /16 B/.test(q('.chg-file[data-path="b.png"]').textContent));
ok("a too-large file stays in the list as a card with the counts kept", /Too large/.test(q('.chg-file[data-path="big.bin"]').textContent) && qa(".chg-row").some((r) => r.dataset.path === "big.bin"));
ok("a very long line falls back to the fixed patch renderer", !!q('.chg-file[data-path="wide.js"] .chg-patch') && q('.chg-file[data-path="wide.js"]').querySelectorAll(".chg-p-add").length === 1);
ok("a mode-only change says so", /Mode 100644/.test(q('.chg-file[data-path="run.sh"]').textContent));
ok("no request carries a free path or revision, only the session, worktree, scope, base and a listed path", state.requests.every((r) => [...new URLSearchParams(r.split("?")[1]).keys()].every((k) => ["sessionId", "wt", "scope", "base", "path", "format"].includes(k))));

// refresh: only open files whose content changed are refetched, and are marked Updated
{
  const before = state.requests.length;
  state.files["a.js"] = text("a.js", "one\ntwo\n", "one\nTWO\nthree\n", { sig: "changed" });
  state.summary = summaryOf([meta("a.js", { sig: "changed", additions: 3 }), meta("b.png", { binary: true }), meta("big.bin", { large: true }), meta("wide.js"), meta("run.sh", { mode: ["100644", "100755"], additions: 0, deletions: 0 }), meta("new.txt", { status: "?", flags: { untracked: true } })]);
  await root._changes.refresh(); await tick(20);
  const fresh = state.requests.slice(before);
  ok("a refresh fetches the summary and only the changed file", fresh.filter((r) => r.startsWith("file")).length === 1 && fresh.some((r) => /^file\?.*path=a\.js/.test(r)));
  const controller = controllers.find((c) => c.options.name === "a.js");
  ok("the open file is updated in place, not rebuilt", controller.updates.length === 1 && controller.updates[0][1] === "one\nTWO\nthree\n" && !controller.destroyed);
  ok("the section is marked Updated", q('.chg-file[data-path="a.js"] .chg-updated').hidden === false);
  const quiet = state.requests.length;
  await root._changes.refresh(); await tick(8);
  ok("an unchanged summary refetches no file", state.requests.length > quiet && state.requests.slice(quiet).every((r) => r.startsWith("summary")));
}

// navigation and keys (focus inside the view only)
{
  const scroll = q(".chg-scroll"); scroll.scrollTop = 0;
  const key = (init, target = root) => { const event = { key: "", altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, target, preventDefault() { this.defaultPrevented = true; }, ...init }; for (const fn of root._on.keydown || []) fn(event); return event; };
  const next = key({ key: "]" });
  ok("] jumps to the next hunk and swallows the key", next.defaultPrevented && scroll.scrollTop !== 0);
  const moved = scroll.scrollTop;
  ok("[ goes back", key({ key: "[" }).defaultPrevented);
  scroll.scrollTop = moved;
  ok("a key typed into a field is left alone", !key({ key: "]" }, { tagName: "INPUT" }).defaultPrevented);
  ok("Ctrl/Meta combinations are left alone", !key({ key: "]", ctrlKey: true }).defaultPrevented && !key({ key: "[", metaKey: true }).defaultPrevented);
  ok("the view registers nothing on the window or document", !(window._on && window._on.keydown) && !(document._on && document._on.keydown));
}

// controls
{
  const click = (el) => (el._on.click || []).forEach((fn) => fn({ target: el }));
  click(q('[data-mode="split"]'));
  ok("Split reaches the open merge views and is remembered", controllers.some((c) => !c.destroyed) && controllers.filter((c) => !c.destroyed).every((c) => c.modes.includes("split")) && localStorage.getItem("clideck.changesMode") === "split");
  click(q(".chg-wrap"));
  ok("the wrap toggle reaches them too", controllers.some((c) => !c.destroyed) && controllers.filter((c) => !c.destroyed).every((c) => c.wraps.includes(true)));
  const before = state.requests.length;
  state.summary = summaryOf([meta("only.js")], { scope: "branch" }); state.files["only.js"] = text("only.js", "a\n", "b\n");
  const base = q(".chg-base"); base.value = "dev"; (base._on.change || []).forEach((fn) => fn());
  click(q('[data-scope="branch"]')); await tick(20);
  const sent = state.requests.slice(before).filter((r) => r.startsWith("summary")).at(-1);
  ok("choosing Branch vs base requests that scope with the chosen base", /scope=branch/.test(sent) && /base=dev/.test(sent));
  ok("the base is remembered per repository", localStorage.getItem("clideck.changesBase.repo1") === "dev");
  ok("the sections follow the new scope", qa(".chg-file").length === 1 && qa(".chg-file")[0].dataset.path === "only.js");
}
root._dispose();

// worker worktrees default to the branch scope; narrow screens force unified
{
  state.info = baseInfo({ defaultScope: "branch" }); state.summary = summaryOf([meta("w.js")], { scope: "branch" }); state.files["w.js"] = text("w.js", "a\n", "b\n");
  localStorage.setItem("clideck.changesMode", "split"); window.innerWidth = 500; calls.length = 0;
  const narrow = view.buildChanges({ id: "S" }); document.body.appendChild(narrow); await tick(30);
  ok("a worker worktree opens on Branch vs base", narrow.querySelector('[data-scope="branch"]').classList.contains("on") && state.requests.some((r) => /scope=branch/.test(r)));
  ok("a narrow screen forces unified even when split is remembered", calls.at(-1).mode === "unified" && narrow.classList.contains("narrow"));
  narrow._dispose(); window.innerWidth = 1200;
}

// bundle failure: the patch renderer, requested from the server
{
  view.__setMergeBundleLoader(async () => { throw new Error("offline"); });
  state.info = baseInfo(); state.summary = summaryOf([meta("c.js")]);
  state.files["c.js"] = text("c.js", "a\n", "b\n");
  state.files["c.js:patch"] = { ok: true, ...meta("c.js"), kind: "patch", patch: "diff --git a/c.js b/c.js\n--- a/c.js\n+++ b/c.js\n@@ -1 +1 @@\n-a\n+b\n" };
  const offline = view.buildChanges({ id: "S" }); document.body.appendChild(offline); await tick(40);
  ok("without the bundle the file comes back as a patch and still renders", state.requests.some((r) => /path=c\.js&format=patch|format=patch.*path=c\.js/.test(r)) && !!offline.querySelector(".chg-patch"));
  offline._dispose();
  view.__setMergeBundleLoader(async () => stubBundle);
}

// the empty state and an unreadable repository
{
  state.info = baseInfo(); state.summary = summaryOf([]);
  const emptyView = view.buildChanges({ id: "S" }); document.body.appendChild(emptyView); await tick(20);
  ok("no changes says so", /No uncommitted changes/.test(emptyView.querySelector(".chg-empty").textContent) && emptyView.querySelector(".chg-empty").hidden === false);
  emptyView._dispose();
  state.info = null;
  globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: "not_a_repo", message: "Not a git repository" }) });
  const broken = view.buildChanges({ id: "S" }); document.body.appendChild(broken); await tick(10);
  ok("a folder that is not a repository gets a plain explanation", /not a Git repository/.test(broken.querySelector(".chg-empty").textContent));
  broken._dispose();
}

// the header action replaces the plugin's button; `show --kind diff` uses the file sections
{
  __clearActionsForTest();
  registerAction("git-diff", { id: "open", label: "Git changes", placements: ["terminal.header"] }, async () => {});
  registerAction("telegram", { id: "pair", label: "Pair", placements: ["terminal.header"] }, async () => {});
  const { registerCoreViewer } = await import("../public/js/ui/viewer-registry.js");
  registerCoreViewer({ kind: "diff", icon: "", build: () => document.createElement("div") });
  view.initChangesView();
  const header = resolveImmediateActions("terminal.header", {}).map((a) => a.pluginId + "/" + a.id).sort();
  ok("the plugin's header button is hidden, the new one shown, others untouched", header.join() === "fork-changes/open,telegram/pair");
  const { viewerFor } = await import("../public/js/ui/viewer-registry.js");
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => ["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,2 @@", "--- gone", "+-- new", " tail", "diff --git a/p.bin b/p.bin", "Binary files a/p.bin and b/p.bin differ"].join("\n") });
  const node = viewerFor("diff").build({ url: "/c/1", name: "x.diff" }, () => {}); document.body.appendChild(node); await tick(12);
  ok("a diff shown by an agent gets per-file sections with counts", node.querySelectorAll(".chg-file").length === 2 && /2 files/.test(node.querySelector(".chg-diff-summary").textContent));
  ok("its removed `-- gone` line is kept and its binary file is a card", node.querySelectorAll(".chg-p-del").length === 1 && /Binary file/.test(node.textContent));
}
// Untrusted names are text, never markup
{
  state.info = baseInfo(); state.summary = summaryOf([meta('<img src=x onerror=alert(1)>.js')]);
  state.files['<img src=x onerror=alert(1)>.js'] = { ok: true, ...meta('<img src=x onerror=alert(1)>.js'), kind: 'binary' };
  globalThis.fetch = async (url) => { const u = new URL(url, 'http://x'); const r = u.pathname.split('/').pop(); const body = r === 'info' ? state.info : r === 'summary' ? state.summary : state.files[u.searchParams.get('path')]; return { ok: true, status: 200, json: async () => body }; };
  const hostile = view.buildChanges({ id: 'S' }); document.body.appendChild(hostile); await tick(20);
  ok('a file name with markup in it is drawn as text', hostile.querySelectorAll('img').length === 0 && hostile.textContent.includes('<img src=x onerror=alert(1)>.js'));
  hostile._dispose();
}

// ── round 2: queueing, busy retries, stale answers, focus, the Updated pill, conflicts and the untracked notice ──
{
  const manyFiles = Array.from({ length: 12 }, (_, i) => meta(`f${i}.js`));
  const fileTexts = Object.fromEntries(manyFiles.map((m) => [m.path, text(m.path, "a\n", "b\n")]));
  let live = 0, peak = 0, busyLeft = 2;
  const info0 = baseInfo();
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop();
    if (route === "info") return { ok: true, status: 200, json: async () => info0 };
    if (route === "summary") return { ok: true, status: 200, json: async () => summaryOf(manyFiles) };
    live++; peak = Math.max(peak, live);
    await new Promise((resolve) => setTimeout(resolve, 15));
    live--;
    if (u.searchParams.get("path") === "f3.js" && busyLeft-- > 0) return { ok: false, status: 503, json: async () => ({ ok: false, error: "busy", message: "Git is busy.", retry: true }) };
    return { ok: true, status: 200, json: async () => fileTexts[u.searchParams.get("path")] };
  };
  controllers.length = 0;
  const many = view.buildChanges({ id: "S" }, { focus: true }); document.body.appendChild(many);
  await tick(10); await waitFor(() => controllers.some((c) => c.options.name === "f3.js") && /f3\.js/.test(many.textContent) && !/Couldn’t load/.test(many.querySelector('.chg-file[data-path="f3.js"]').textContent), { timeout: 8000, label: "the busy file to be retried and loaded" }); await tick(20);
  ok("twelve open sections never have more than three file requests out at once", peak <= 3 && peak >= 2);
  ok("a busy answer is retried until the file loads", controllers.some((c) => c.options.name === "f3.js") && !/Couldn’t load/.test(many.querySelector('.chg-file[data-path="f3.js"]').textContent));
  ok("the view takes focus when the tab opens, so the keys work at once", document.activeElement === many);
  many._dispose();
  const quiet = view.buildChanges({ id: "S" }); document.body.appendChild(quiet); document.body.focus && document.body.focus(); document.activeElement = document.body; await tick(10);
  ok("a view restored in the background does not take focus", document.activeElement !== quiet);
  quiet._dispose();
}
{
  // a scope switch during a poll: the slow old answer is dropped, the new scope is requested at once
  const staged = meta("staged.js", { flags: { staged: true } }), loose = [meta("u1.js"), meta("u2.js"), meta("u3.js")];
  const releases = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop(); const scope = u.searchParams.get("scope");
    if (route === "info") return { ok: true, status: 200, json: async () => baseInfo() };
    if (route === "summary") {
      const body = summaryOf(scope === "staged" ? [staged] : loose, { scope });
      if (scope !== "staged" && state.hold) await new Promise((resolve) => releases.push(resolve));
      return { ok: true, status: 200, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => text(u.searchParams.get("path"), "a\n", "b\n") };
  };
  state.hold = false;
  const racing = view.buildChanges({ id: "S" }); document.body.appendChild(racing); await tick(30);
  const click = (el) => (el._on.click || []).forEach((fn) => fn({ target: el }));
  state.hold = true;
  const poll = racing._changes.refresh();                      // an Uncommitted poll that is slow to answer
  await tick(4);
  click(racing.querySelector('[data-scope="staged"]')); await tick(20);
  ok("the new scope is shown even though the old poll is still out", [...racing.querySelectorAll(".chg-file")].map((el) => el.dataset.path).join() === "staged.js");
  releases.splice(0).forEach((release) => release()); await poll; await tick(20);
  ok("the old scope's late answer is dropped", [...racing.querySelectorAll(".chg-file")].map((el) => el.dataset.path).join() === "staged.js" && racing.querySelectorAll(".chg-row").length === 1);
  state.hold = false;
  racing._dispose();
}
{
  // the Updated pill clears once the file is visited; a collapsed file whose content changed gets it too; conflicts; the untracked notice
  const one = meta("a.js"), two = meta("b.js"), con = meta("c.js", { status: "U", flags: { conflict: true, staged: true, unstaged: true } });
  let files = [one, two, con], untracked = { more: 300, directories: 2 };
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop();
    if (route === "info") return { ok: true, status: 200, json: async () => baseInfo() };
    if (route === "summary") return { ok: true, status: 200, json: async () => summaryOf(files, { untracked }) };
    const path = u.searchParams.get("path"); const m = files.find((f) => f.path === path);
    if (path === "c.js") return { ok: true, status: 200, json: async () => ({ ok: true, ...m, kind: "text", old: "a\n", new: "<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> x\n" }) };
    return { ok: true, status: 200, json: async () => text(path, "a\n", "b\n", { sig: m.sig }) };
  };
  const v = view.buildChanges({ id: "S" }); document.body.appendChild(v); await tick(30);
  ok("a conflicted file shows once with a U badge", [...v.querySelectorAll(".chg-row .chg-badge")].filter((b) => b.textContent === "U").length === 1 && v.querySelectorAll('.chg-file[data-path="c.js"]').length === 1);
  ok("a conflicted file's diff says the markers are part of the file", /Merge conflict/.test(v.querySelector('.chg-file[data-path="c.js"]').textContent));
  ok("the untracked notice says how many files and folders are not shown", /300 more untracked files/.test(v.querySelector(".chg-notice").textContent) && /2 untracked folders/.test(v.querySelector(".chg-notice").textContent) && v.querySelector(".chg-notice").hidden === false);
  files = [meta("a.js", { sig: "a2" }), two, con];
  await v._changes.refresh(); await tick(20);
  const pill = v.querySelector('.chg-file[data-path="a.js"] .chg-updated');
  ok("an edited open file is marked Updated", pill.hidden === false);
  const row = [...v.querySelectorAll(".chg-row")].find((r) => r.dataset.path === "a.js");
  (row._on.click || []).forEach((fn) => fn({ target: row }));
  ok("visiting the file clears the Updated mark", pill.hidden === true);
  v._changes.sections.get("b.js").card.set(false); files = [meta("a.js", { sig: "a2" }), meta("b.js", { sig: "b2" }), con];
  await v._changes.refresh(); await tick(20);
  ok("a collapsed file whose content changed is marked Updated too", v.querySelector('.chg-file[data-path="b.js"] .chg-updated').hidden === false);
  v._dispose();
}
{
  const { readFileSync } = await import("node:fs");
  ok("the tab has its own icon rather than the HTML document mark", /"\$core\/changes":\s*icon\(/.test(readFileSync(new URL("../public/js/ui/content-dock.js", import.meta.url), "utf8")));
  const merge = readFileSync(new URL("../tools/code-merge-entry.js", import.meta.url), "utf8");
  ok("both diff editors are read-only and not editable (no phone keyboard)", /EditorState\.readOnly\.of\(true\), EditorView\.editable\.of\(false\)/.test(merge));
}

// ── round 3: a file newer than the summary must not loop, and counts say what a file is ──
{
  let fileRequests = 0, summaryRequests = 0, summaryFails = false;
  const stale = meta("lag.js", { sig: "old" });
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop();
    if (route === "info") return { ok: true, status: 200, json: async () => baseInfo() };
    if (route === "summary") { summaryRequests++; return summaryFails ? { ok: false, status: 500, json: async () => ({ ok: false, error: "git_failed", message: "no" }) } : { ok: true, status: 200, json: async () => summaryOf([stale]) }; }
    fileRequests++;
    return { ok: true, status: 200, json: async () => text("lag.js", "a\n", "b\n", { sig: "newer" }) };   // the file is always newer than the summary
  };
  const lag = view.buildChanges({ id: "S" }); document.body.appendChild(lag);
  const summariesBefore = summaryRequests;                      // none yet: the first poll, then the one the newer file asks for, then ours
  await tick(30);
  ok("the file opened as a diff, not an error card", !lag.querySelector(".chg-retry") && !!lag.querySelector('.chg-file[data-path="lag.js"] .cm-editor'));
  const filesBefore = fileRequests;
  summaryFails = true;                                           // and from here on the summary cannot catch up
  await lag._changes.refresh(); await waitFor(() => summaryRequests - summariesBefore >= 3, { timeout: 8000, label: "the lagging summary to be asked for again" }); await tick(20);
  ok("a file newer than a lagging or failing summary is loaded once, not in a loop (" + (fileRequests - filesBefore) + " more file requests)", fileRequests - filesBefore <= 1);
  ok("it asks for a fresh summary instead of reloading the file, and keeps its diff", summaryRequests - summariesBefore >= 3 && !lag.querySelector(".chg-retry") && !!lag.querySelector('.chg-file[data-path="lag.js"] .cm-editor'));
  lag._dispose();
}
{
  state.info = baseInfo();
  state.summary = summaryOf([meta("img.png", { binary: true, additions: 0, deletions: 0 }), meta("run.sh", { mode: ["100644", "100755"], additions: 0, deletions: 0 }), meta("empty.txt", { status: "?", additions: 0, deletions: 0 })]);
  state.files = { "img.png": { ok: true, ...meta("img.png"), kind: "binary" }, "run.sh": { ok: true, ...meta("run.sh"), kind: "identical", mode: ["100644", "100755"] }, "empty.txt": { ok: true, ...meta("empty.txt"), kind: "card", reason: "empty", note: "This file is empty." } };
  globalThis.fetch = async (url) => { const u = new URL(url, "http://x"); const r = u.pathname.split("/").pop(); const body = r === "info" ? state.info : r === "summary" ? state.summary : state.files[u.searchParams.get("path")]; return { ok: true, status: 200, json: async () => body }; };
  const kinds = view.buildChanges({ id: "S" }); document.body.appendChild(kinds); await tick(30);
  const rowText = (p) => [...kinds.querySelectorAll(".chg-row")].find((r) => r.dataset.path === p).textContent;
  ok("a binary file says binary, not +0 −0", /binary/.test(rowText("img.png")) && !/\+0/.test(rowText("img.png")));
  ok("a mode-only change says mode, not +0 −0", /mode/.test(rowText("run.sh")) && !/\+0/.test(rowText("run.sh")));
  ok("an empty file is a card, not an empty editor", /Empty file/.test(kinds.querySelector('.chg-file[data-path="empty.txt"]').textContent));
  kinds._dispose();
}
// ── the list reads in its sort order: directory (dimmed) first, then the name, on one line ──
{
  const files = [meta("src/a/one.js"), meta("src/b/two.js"), meta("top.js")];
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop();
    if (route === "info") return { ok: true, status: 200, json: async () => baseInfo() };
    if (route === "summary") return { ok: true, status: 200, json: async () => summaryOf(files) };
    const path = u.searchParams.get("path"); return { ok: true, status: 200, json: async () => text(path, "a\n", "b\n", { sig: "s-" + path }) };
  };
  const v = view.buildChanges({ id: "S" }); document.body.appendChild(v); await tick(30);
  const names = [...v.querySelectorAll(".chg-row .chg-name")];
  const kids = (n) => n.children.map((c) => c.className || c.tag);
  ok("a row shows the directory before the name, as a dimmed prefix", names[0].children[0].className === "chg-dir" && names[0].children[0].textContent === "src/a/" && names[0].children[1].tag === "b" && names[0].children[1].textContent === "one.js");
  ok("a row carries the full path as its tooltip, name included", names[0].title === "src/a/one.js" && names[2].title === "top.js");
  ok("the rows read in path order", names.map((n) => n.textContent).join() === "src/a/one.js,src/b/two.js,top.js");
  ok("a file in the top directory has no prefix", names[2].children.length === 1 && names[2].children[0].tag === "b");
  v._dispose();
}

// ── the repository chooser: not_a_repo draws the list, a pick rides on every request, picks are remembered ──
{
  const repoList = [
    { id: "idAAAAAAAAAAAAAA", path: "/w/alpha", name: "alpha", rel: "alpha", kind: "repo", branch: "main", active: 3, where: "below" },
    { id: "idBBBBBBBBBBBBBBB", path: "/w/beta", name: "beta", rel: "beta", kind: "repo", branch: "dev", active: 2, where: "below" },
    { id: "idCCCCCCCCCCCCCCC", path: "/w/beta-wt", name: "beta-wt", rel: "beta-wt", kind: "worktree", branch: "wt", active: 1, where: "below" },
  ];
  const sentRequests = [];
  const held = { alpha: null };   // a deferred answer for alpha's summary
  const infoOf = (repo) => baseInfo({ root: repo.path, repo: { id: repo.id, path: repo.path, name: repo.name }, branch: repo.branch, repoKey: "key-" + repo.name, selected: "wt-" + repo.name, worktrees: [{ id: "wt-" + repo.name, name: repo.name, branch: repo.branch, home: true }] });
  const router = { notARepoAtHome: true, knownIds: new Set(repoList.map((r) => r.id)), reposFail: false };
  globalThis.fetch = async (url) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop(); const id = u.searchParams.get("repo");
    sentRequests.push(route + "?" + u.searchParams.toString());
    const reply = (body, status = 200) => ({ ok: status === 200 && body.ok !== false, status, json: async () => body });
    if (route === "repos" && router.registerFrom && u.searchParams.get("from") === router.registerFrom.path) router.knownIds.add(router.registerFrom.id);
    if (route === "repos") return router.reposFail ? reply({ ok: false, error: "bad_from", message: "nope" }, 400) : reply({ ok: true, root: "/w", home: null, live: null, partial: true, scanned: 5, repos: repoList });
    const repo = repoList.find((r) => r.id === id) || (id ? undefined : { id: "idHOMEHOMEHOME000", path: "/w/home", name: "home", branch: "main" });
    if (id && (!repo || !router.knownIds.has(id))) return reply({ ok: false, error: "bad_repo", message: "Choose a repository from the list." }, 400);
    if (!id && router.notARepoAtHome) return reply({ ok: false, error: "not_a_repo", message: "Not a git repository" }, 409);
    if (route === "info") return reply(infoOf(repo));
    if (route === "summary") {
      const body = summaryOf([meta(repo.name + ".js")]);
      if (repo.name === "alpha" && held.alpha) { await held.alpha; }
      return reply(body);
    }
    return reply(text(u.searchParams.get("path"), "a\n", "b\n"));
  };
  const clickEl = (el) => (el._on.click || []).forEach((fn) => fn({ target: el }));
  const rowsOf = (v) => [...v.querySelectorAll(".chg-repo-row")];

  localStorage.removeItem("clideck.changesRepo:R1");
  const v = view.buildChanges({ id: "R1" }); document.body.appendChild(v); await tick(30);
  ok("not_a_repo draws the repository list in place of the dead end", rowsOf(v).length === 3 && /Choose one/.test(v.querySelector(".chg-empty").textContent) && !!v.querySelector(".chg-empty .chg-repos"));
  ok("the list was asked for once, with no repo and no from", sentRequests.filter((r) => r.startsWith("repos")).length === 1 && !/repo=|from=/.test(sentRequests.find((r) => r.startsWith("repos"))));
  ok("a partial scan says so", /stopped at its limits/.test(v.querySelector(".chg-repos-note").textContent));
  const filter = v.querySelector(".chg-repos-filter");
  filter.value = "wt"; (filter._on.input || []).forEach((fn) => fn({ target: filter }));
  ok("the filter narrows the list", rowsOf(v).length === 1 && rowsOf(v)[0].dataset.id === "idCCCCCCCCCCCCCCC");
  filter.value = "beta"; (filter._on.input || []).forEach((fn) => fn({ target: filter }));
  ok("the filter matches names", rowsOf(v).length === 2);
  const before = sentRequests.length;
  clickEl(rowsOf(v)[0]); await tick(30);
  const after = sentRequests.slice(before);
  ok("a pick asks for info with the repo, then the summary with it", /^info\?.*repo=idBBBBBBBBBBBBBBB/.test(after[0]) && after.some((r) => /^summary\?.*repo=idBBBBBBBBBBBBBBB/.test(r)));
  ok("the view shows that repository: files, button label", v.querySelectorAll(".chg-row").length === 1 && v.querySelector(".chg-row").dataset.path === "beta.js" && v.querySelector(".chg-repo-text").textContent === "beta");
  ok("later file requests carry the repo", sentRequests.slice(before).some((r) => /^file\?.*repo=idBBBBBBBBBBBBBBB.*path=beta\.js|^file\?.*path=beta\.js.*repo=idBBBBBBBBBBBBBBB/.test(r)));
  ok("the pick is remembered per session", JSON.parse(localStorage.getItem("clideck.changesRepo:R1")).id === "idBBBBBBBBBBBBBBB");
  // reopening from the button: Escape closes it, a pick of another repository switches
  clickEl(v.querySelector(".chg-repo-btn")); await tick(10);
  const pop = v.querySelector(".chg-repos");
  ok("the button opens the list as a popover with the current repository marked", !pop.hidden && pop.classList.contains("pop") && v.querySelector(".chg-repo-btn").getAttribute("aria-expanded") === "true" && rowsOf(v).some((r) => r.classList.contains("current") && r.dataset.id === "idBBBBBBBBBBBBBBB"));
  (pop._on.keydown || []).forEach((fn) => fn({ key: "Escape", target: pop, preventDefault() {}, stopPropagation() {} }));
  ok("Escape closes it and returns focus to the button", pop.hidden && document.activeElement === v.querySelector(".chg-repo-btn") && v.querySelector(".chg-repo-btn").getAttribute("aria-expanded") === "false");
  // an older answer after a switch is dropped
  let release; held.alpha = new Promise((resolve) => { release = resolve; });
  clickEl(v.querySelector(".chg-repo-btn")); await tick(10);
  clickEl(rowsOf(v).find((r) => r.dataset.id === "idAAAAAAAAAAAAAA")); await tick(10);       // alpha's summary is held
  held.alpha = null;
  clickEl(v.querySelector(".chg-repo-btn")); await tick(10);
  clickEl(rowsOf(v).find((r) => r.dataset.id === "idBBBBBBBBBBBBBBB")); await tick(20);
  release(); await tick(30);
  ok("an older repository's answer arriving after a switch is dropped", v.querySelectorAll(".chg-row").length === 1 && v.querySelector(".chg-row").dataset.path === "beta.js");
  // the session folder button resets
  clickEl(v.querySelector(".chg-repo-btn")); await tick(10);
  const resetButton = [...v.querySelectorAll(".chg-repos-actions .chg-btn")].find((b) => b.textContent === "Session folder");
  ok("Session folder is offered once a pick or folder is set", resetButton && !resetButton.hidden);
  clickEl(resetButton); await tick(30);
  ok("it forgets the pick and shows the chooser again", localStorage.getItem("clideck.changesRepo:R1") === "" && rowsOf(v).length === 3);
  v._dispose();

  // a stored pick is restored on the next open
  localStorage.setItem("clideck.changesRepo:R2", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", from: "/w" }));
  sentRequests.length = 0;
  const r2 = view.buildChanges({ id: "R2" }); document.body.appendChild(r2); await tick(30);
  ok("a stored pick is sent with the first request", /^info\?.*repo=idBBBBBBBBBBBBBBB/.test(sentRequests[0]) && r2.querySelector(".chg-repo-text").textContent === "beta" && r2.querySelectorAll(".chg-row").length === 1);
  r2._dispose();

  // a stale stored pick: the list is refetched once, then the view falls back to the session folder
  router.knownIds.delete("idBBBBBBBBBBBBBBB"); router.notARepoAtHome = false;
  sentRequests.length = 0;
  localStorage.setItem("clideck.changesRepo:R3", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", from: "/w" }));
  const r3 = view.buildChanges({ id: "R3" }); document.body.appendChild(r3); await tick(40);
  const kinds = sentRequests.map((r) => r.split("?")[0] + (/repo=/.test(r) ? "+repo" : ""));
  ok("a stale pick: info, one repos refetch (with from), a retry, then info without it", kinds.slice(0, 4).join() === "info+repo,repos,info+repo,info" && /from=%2Fw/.test(sentRequests[1]));
  ok("it falls back to the session folder and forgets the pick", localStorage.getItem("clideck.changesRepo:R3") === "" && r3.querySelectorAll(".chg-row").length >= 1);
  r3._dispose();

  // after an engine restart, with a folder browsed elsewhere since the pick: recovery rescans the picked repository
  // itself (stored at pick time), quietly, and keeps the pick
  router.knownIds.delete("idBBBBBBBBBBBBBBB"); router.registerFrom = { path: "/w/beta", id: "idBBBBBBBBBBBBBBB" };
  sentRequests.length = 0;
  localStorage.setItem("clideck.changesRepo:R4", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", from: "/elsewhere", path: "/w/beta" }));
  const r4 = view.buildChanges({ id: "R4" }); document.body.appendChild(r4); await tick(40);
  const kinds4 = sentRequests.map((r) => r.split("?")[0] + (/repo=/.test(r) ? "+repo" : ""));
  ok("recovery rescans from the picked repository, not the browsed folder", kinds4.slice(0, 3).join() === "info+repo,repos,info+repo" && /from=%2Fw%2Fbeta/.test(sentRequests[1]));
  ok("the pick survives and its repository is shown", JSON.parse(localStorage.getItem("clideck.changesRepo:R4")).id === "idBBBBBBBBBBBBBBB" && r4.querySelector(".chg-repo-text").textContent === "beta");
  r4._dispose();
  router.registerFrom = null;

  // a pick stores the repository's path for that recovery
  router.notARepoAtHome = true; router.knownIds.add("idAAAAAAAAAAAAAA");
  localStorage.removeItem("clideck.changesRepo:R5");
  const r5 = view.buildChanges({ id: "R5" }); document.body.appendChild(r5); await tick(30);
  clickEl(rowsOf(r5).find((r) => r.dataset.id === "idAAAAAAAAAAAAAA")); await tick(30);
  ok("a pick stores the repository's path", JSON.parse(localStorage.getItem("clideck.changesRepo:R5")).path === "/w/alpha");
  r5._dispose();

  // not_a_repo: opening the list from the button and closing it puts the list back into the message
  localStorage.removeItem("clideck.changesRepo:R6");
  const r6 = view.buildChanges({ id: "R6" }); document.body.appendChild(r6); await tick(30);
  ok("the message hosts the list", !!r6.querySelector(".chg-empty .chg-repos"));
  clickEl(r6.querySelector(".chg-repo-btn")); await tick(10);
  ok("the button moves it into a popover", !r6.querySelector(".chg-empty .chg-repos") && r6.querySelector(".chg-repos").classList.contains("pop"));
  clickEl(r6.querySelector(".chg-repo-btn")); await tick(10);
  const back = r6.querySelector(".chg-empty .chg-repos");
  ok("closing it returns the list to the message, visible", !!back && !back.hidden && !back.classList.contains("pop") && rowsOf(r6).length === 3);
  r6._dispose();

  // "Browse…" puts the folder picker (a modal) over the popover: a click inside it is not a click outside the list
  router.notARepoAtHome = false; router.knownIds = new Set(repoList.map((r) => r.id));
  localStorage.setItem("clideck.changesRepo:R7", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", path: "/w/beta" }));
  const r7 = view.buildChanges({ id: "R7" }); document.body.appendChild(r7); await tick(30);
  clickEl(r7.querySelector(".chg-repo-btn")); await tick(10);
  const pop7 = r7.querySelector(".chg-repos");
  const outside = (target) => fakeDom.docFire("pointerdown", { type: "pointerdown", target });
  const overlay = document.createElement("div"); overlay.className = "fp-overlay";
  const inModal = document.createElement("button"); overlay.appendChild(inModal); document.body.appendChild(overlay);
  document.body.classList.add("cd-modal-open");
  outside(inModal);
  ok("a click inside the folder picker leaves the list open", !pop7.hidden);
  document.body.classList.remove("cd-modal-open");
  outside(inModal);
  ok("so does one on the picker's overlay while it closes", !pop7.hidden);
  overlay.remove();
  const elsewhere = document.createElement("div"); document.body.appendChild(elsewhere);
  outside(elsewhere);
  ok("a click anywhere else still closes it", pop7.hidden && r7.querySelector(".chg-repo-btn").getAttribute("aria-expanded") === "false");
  elsewhere.remove();
  r7._dispose();

  // "Browse…" answers through the folder picker, which can outlive the tab: a folder chosen after the view closed is
  // dropped (no rescan, nothing remembered); the same choice on a live view rescans from it
  {
    const { store } = await import("../public/js/store.js");
    const browseOnce = async (id, closeFirst) => {
      localStorage.setItem("clideck.changesRepo:" + id, JSON.stringify({ id: "idBBBBBBBBBBBBBBB", path: "/w/beta" }));
      const v = view.buildChanges({ id }); document.body.appendChild(v); await tick(30);
      clickEl(v.querySelector(".chg-repo-btn")); await tick(10);
      clickEl([...v.querySelectorAll(".chg-repos-actions .chg-btn")].find((b) => b.textContent === "Browse…")); await tick(20);
      // the newest picker: a closed one stays in the page for its 180 ms fade
      const start = document.querySelectorAll(".fp-path").at(-1)?.textContent;
      store.applyEvent({ type: "dirs.list.result", path: start, success: true, resolvedPath: "/picked", entries: [] }); await tick();
      const select = document.querySelectorAll("button").filter((b) => b.className === "fp-select").at(-1);
      if (closeFirst) v._dispose();
      sentRequests.length = 0;
      select?._fire("click"); await tick(20);
      if (!closeFirst) v._dispose();
      return { opened: !!select && start === "/w/beta", rescans: sentRequests.filter((r) => r.startsWith("repos") && /from=%2Fpicked/.test(r)).length, stored: JSON.parse(localStorage.getItem("clideck.changesRepo:" + id)).from };
    };
    const live = await browseOnce("R10", false);
    ok("(control) Browse… on a live view rescans from the chosen folder and remembers it", live.opened && live.rescans === 1 && live.stored === "/picked");
    const closed = await browseOnce("R11", true);
    ok("a folder chosen after the view closed is dropped: no rescan, nothing remembered", closed.opened && closed.rescans === 0 && closed.stored === undefined);
  }

  // a pick that goes bad on a file or a worktree switch (not only on a poll) restarts on the session folder, so no
  // request is left carrying the dropped repository's worktree id
  const bothTrees = (repo) => ({ ...infoOf(repo), worktrees: [{ id: "wt-" + repo.name, name: repo.name, branch: repo.branch, home: true }, { id: "wt2-" + repo.name, name: repo.name + "-2", branch: "two" }] });
  const plainFetch = globalThis.fetch;
  let forget = null;   // { route, id }: that route answers bad_repo for that id, and a rescan does not bring it back
  globalThis.fetch = async (url, init) => {
    const u = new URL(url, "http://x"); const route = u.pathname.split("/").pop(); const id = u.searchParams.get("repo");
    if (forget && id === forget.id && (route === forget.route || route === "info" && forget.route === "info")) {
      sentRequests.push(route + "?" + u.searchParams.toString());
      return { ok: false, status: 400, json: async () => ({ ok: false, error: "bad_repo", message: "Choose a repository from the list." }) };
    }
    if (route === "info" && id === "idBBBBBBBBBBBBBBB") { sentRequests.push(route + "?" + u.searchParams.toString()); return { ok: true, status: 200, json: async () => bothTrees(repoList[1]) }; }
    return plainFetch(url, init);
  };
  const staleWt = () => sentRequests.filter((r) => /wt=wt2?-beta/.test(r) && !/repo=id/.test(r));
  const homeShown = (v) => v.querySelector(".chg-repo-text").textContent === "home" && [...v.querySelectorAll(".chg-row")].some((r) => r.dataset.path === "home.js");

  localStorage.setItem("clideck.changesRepo:R8", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", path: "/w/beta" }));
  const r8 = view.buildChanges({ id: "R8" }); document.body.appendChild(r8); await tick(30);
  ok("(set-up) the picked repository is shown with two worktrees", r8.querySelector(".chg-repo-text").textContent === "beta" && !r8.querySelector(".chg-wt").hidden);
  sentRequests.length = 0; forget = { route: "info", id: "idBBBBBBBBBBBBBBB" };
  const wtSelect = r8.querySelector(".chg-wt"); wtSelect.value = "wt2-beta"; (wtSelect._on.change || []).forEach((fn) => fn());
  await tick(40);
  ok("a worktree switch that meets a dropped pick restarts on the session folder", homeShown(r8) && localStorage.getItem("clideck.changesRepo:R8") === "");
  ok("and nothing is asked with the dropped repository's worktree and no repository", staleWt().length === 0 && r8._changes.state.wt === "wt-home");
  r8._dispose();

  forget = null;
  localStorage.setItem("clideck.changesRepo:R9", JSON.stringify({ id: "idBBBBBBBBBBBBBBB", path: "/w/beta" }));
  const r9 = view.buildChanges({ id: "R9" }); document.body.appendChild(r9); await tick(30);
  sentRequests.length = 0; forget = { route: "file", id: "idBBBBBBBBBBBBBBB" };
  const betaSection = r9._changes.sections.get("beta.js");
  betaSection.state = "idle"; betaSection.card.set(false); betaSection.card.head._fire("click");   // reopened: loads the file
  await tick(40);
  ok("a file request that meets a dropped pick restarts on the session folder too", homeShown(r9) && localStorage.getItem("clideck.changesRepo:R9") === "");
  ok("without a request for the old worktree", staleWt().length === 0 && !r9.querySelector(".chg-retry"));
  ok("the drop asked: file, a quiet rescan, file again, then the session folder's info", sentRequests.map((r) => r.split("?")[0] + (/repo=id/.test(r) ? "+repo" : "")).slice(0, 4).join() === "file+repo,repos,file+repo,info");
  r9._dispose();
  globalThis.fetch = plainFetch; forget = null;
}

// ── the repository picker on its own (public/js/changes/repos.js): keys, ARIA, labels, counts and the filter ──
{
  const { createRepoPicker, matches } = await import("../public/js/changes/repos.js");
  const picks = []; let closes = 0, browses = 0, rescans = 0, resets = 0;
  const p = createRepoPicker({ onPick: (repo) => picks.push(repo.id), onClose: () => closes++, onBrowse: () => browses++, onRescan: () => rescans++, onReset: () => resets++ });
  document.body.appendChild(p.el); p.el.hidden = false;
  const list = p.el.querySelector(".chg-repos-list"), note = p.el.querySelector(".chg-repos-note");
  const rows = () => [...p.el.querySelectorAll(".chg-repo-row")];
  const activeIndex = () => rows().findIndex((r) => r.classList.contains("active"));
  const key = (name, target = p.filter) => { const event = { key: name, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} }; p.el._fire("keydown", event); return event; };
  const type = (value) => { p.filter.value = value; p.filter._fire("input"); };
  const repos = [
    { id: "r0", path: "/w", name: "w", rel: ".", kind: "repo", branch: "main", where: "session" },
    { id: "r1", path: "/w/api", name: "api", rel: "api", kind: "worktree", branch: "feature/login", where: "below" },
    { id: "r2", path: "/w/lib/vendor", name: "vendor", rel: "lib/vendor", kind: "submodule", branch: "", where: "nearby" },
  ];
  ok("picker: the filter is a combobox that controls the listbox", p.filter.getAttribute("role") === "combobox" && p.filter.getAttribute("aria-controls") === list.id && list.getAttribute("role") === "listbox" && !!list.id);
  ok("picker: before any data the combobox is collapsed and names no active row", p.filter.getAttribute("aria-expanded") === "false" && !p.filter.hasAttribute("aria-activedescendant"));
  p.set({ data: { root: "/w", repos, partial: false }, current: "r1", canReset: false });
  ok("picker: the current repository starts active, marked current and selected", activeIndex() === 1 && rows()[1].classList.contains("current") && rows()[1].getAttribute("aria-selected") === "true"
    && rows().filter((r) => r.getAttribute("aria-selected") === "true").length === 1 && !rows()[0].classList.contains("current"));
  ok("picker: aria-activedescendant names the active row, and the list is expanded", p.filter.getAttribute("aria-activedescendant") === list.id + "-1" && rows()[1].id === list.id + "-1" && p.filter.getAttribute("aria-expanded") === "true");
  const pathOf = (i) => rows()[i].querySelector(".chg-repo-path").textContent, tagsOf = (i) => rows()[i].querySelectorAll(".chg-repo-tag").map((n) => n.textContent);
  ok("picker: a repository at the scan root shows its full path, others their relative path", pathOf(0) === "/w" && pathOf(1) === "api" && pathOf(2) === "lib/vendor");
  ok("picker: kind and source tags; a plain repository found below has none", tagsOf(0).join() === "session folder" && tagsOf(1).join() === "worktree" && tagsOf(2).join() === "submodule,next to the session folder");
  ok("picker: the branch is shown when there is one", rows()[1].querySelector(".chg-repo-branch").textContent === "feature/login" && !rows()[2].querySelector(".chg-repo-branch"));
  ok("picker: the note counts in the plural and names the folder", note.textContent === "3 repositories · in /w");
  ok("picker: Session folder is hidden without a pick", p.el.querySelectorAll(".chg-btn").find((b) => b.textContent === "Session folder").hidden === true);

  const down = key("ArrowDown");
  ok("picker: Down moves to the next row and is swallowed", activeIndex() === 2 && down.defaultPrevented && p.filter.getAttribute("aria-activedescendant") === list.id + "-2");
  key("ArrowDown");
  ok("picker: Down on the last row wraps to the first", activeIndex() === 0);
  const up = key("ArrowUp");
  ok("picker: Up on the first row wraps to the last", activeIndex() === 2 && up.defaultPrevented);
  key("ArrowUp");
  ok("picker: Up moves back one", activeIndex() === 1);
  ok("picker: Enter outside the filter picks nothing", !key("Enter", rows()[0]).defaultPrevented && picks.length === 0);
  const enter = key("Enter");
  ok("picker: Enter in the filter picks the active row", picks.join() === "r1" && enter.defaultPrevented);
  key("Escape");
  ok("picker: Escape asks to close", closes === 1);
  ok("picker: another key does nothing", !key("a").defaultPrevented && picks.length === 1 && closes === 1);

  type("worktree");
  ok("picker: the filter matches the kind tag, and the count is singular", rows().map((r) => r.dataset.id).join() === "r1" && note.textContent.startsWith("1 repository ·"));
  type("login");
  ok("picker: the filter matches the branch", rows().map((r) => r.dataset.id).join() === "r1");
  type("lib/vendor");
  ok("picker: the filter matches the relative path", rows().map((r) => r.dataset.id).join() === "r2");
  type("/w/api");
  ok("picker: the filter matches the full path", rows().map((r) => r.dataset.id).join() === "r1");
  type("API LOGIN");
  ok("picker: every word must match, in any case", rows().map((r) => r.dataset.id).join() === "r1");
  type("api vendor");
  ok("picker: words that no one repository holds match nothing", rows().length === 0 && note.textContent.startsWith("No repository matches."));
  ok("picker: with no rows nothing is active and the list is collapsed", !p.filter.hasAttribute("aria-activedescendant") && p.filter.getAttribute("aria-expanded") === "false");
  key("ArrowDown"); key("Enter");
  ok("picker: keys on an empty list do nothing", picks.length === 1);
  type("repo");
  ok("picker: a plain repository has no kind word to match", rows().length === 0);
  type("");
  ok("picker: clearing the filter shows all, active on the current one again", rows().length === 3 && activeIndex() === 1);
  key("ArrowUp"); type("w");
  ok("picker: typing puts the active row back on the current repository", rows().length === 3 && activeIndex() === 1);
  ok("picker: matches() with only spaces matches everything", matches(repos[0], "   ") && !matches(repos[0], "zzz"));

  key("ArrowDown");
  p.set({ data: { root: "/w", repos: repos.slice(0, 2) } });
  ok("picker: an active row past a shorter list moves to its last row", activeIndex() === 1 && note.textContent === "2 repositories · in /w");
  p.set({ data: { root: "/x", repos: [], partial: true }, canReset: true });
  ok("picker: an empty scan says none were found, and that it stopped at its limits", /^No repositories found\. · in \/x · The search stopped at its limits/.test(note.textContent));
  ok("picker: Session folder shows once there is a pick", p.el.querySelectorAll(".chg-btn").find((b) => b.textContent === "Session folder").hidden === false);
  p.set({ loading: true });
  ok("picker: while looking it says so and Rescan waits", note.textContent === "Looking for repositories…" && p.el.querySelectorAll(".chg-btn").find((b) => b.textContent === "Rescan").disabled === true);
  p.set({ loading: false, error: "boom" });
  ok("picker: an error is shown", note.textContent === "Couldn’t look for repositories: boom");
  for (const [label, count] of [["Browse…", () => browses], ["Rescan", () => rescans], ["Session folder", () => resets], ["Close", () => closes]]) {
    const before = count(); p.el.querySelectorAll(".chg-btn").find((b) => b.textContent === label)._fire("click");
    ok(`picker: ${label} calls its handler`, count() === before + 1);
  }
  p.inline(true);
  ok("picker: inline there is no Close button", p.closeButton.hidden === true && p.el.classList.contains("inline"));
  p.set({ data: { root: "/w", repos }, error: "" }); p.clearFilter(); type("api"); p.clearFilter();
  ok("picker: clearFilter empties the filter and shows every row", p.filter.value === "" && rows().length === 3);
  p.set({ data: { root: "/w", repos: [] } }); key("ArrowDown"); key("ArrowUp");
  p.set({ data: { root: "/w", repos }, current: "r2" });
  ok("picker: arrows on an empty list leave nothing behind: the next list starts on its current row", activeIndex() === 2 && p.filter.getAttribute("aria-activedescendant") === list.id + "-2");
  p.el.remove();
}
const failed = checks.filter(([, pass]) => !pass);
console.log(failed.length ? `✗ ${failed.length} failed` : `✓ ${checks.length} passed, 0 failed`);
process.exit(failed.length ? 1 : 0);
