// IT: the Changes view (public/js/fork-changes-view.js, fork-diff-ui.js) in the fake DOM. The CodeMirror merge bundle
// is a stand-in (the fake DOM cannot run CodeMirror) and the engine is a fetch stub; under test are the decisions: what
// is requested, what is drawn for each kind of file, what a refresh refetches, and what the toolbar and keys do.
import { installFakeDom } from "./fakedom.mjs";
import { waitFor } from './it-harness.mjs';
installFakeDom();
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
const failed = checks.filter(([, pass]) => !pass);
console.log(failed.length ? `✗ ${failed.length} failed` : `✓ ${checks.length} passed, 0 failed`);
process.exit(failed.length ? 1 : 0);
