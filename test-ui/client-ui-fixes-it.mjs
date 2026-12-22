// IT — regression tests for the client-ui-fixes cleanup batch (T-151..T-178, T-190 JS half, D-20). Each section
// drives the real module in the fake DOM. Most checks fail at the base commit; the few that pass there are preconditions
// (the thing under test has to be reachable first) or behaviour that was already right and is guarded here.
import { installFakeDom, installFakeWs } from "./fakedom.mjs";
const dom = installFakeDom();
const ws = installFakeWs();
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "Linux x86_64", clipboard: { writeText: async () => {} } } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pass = 0, fail = 0;
const ok = (name, condition) => { if (condition) { pass++; console.log("  ok   " + name); } else { fail++; console.log("  FAIL " + name); } };
const mk = (tag, cls, parent = document.body) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; };
window.localStorage = localStorage;
const unhandled = []; process.on("unhandledRejection", (reason) => unhandled.push(reason));

const { store } = await import("../public/js/store.js");
const { renderMarkdown, renderJson, renderChart, renderTestResults, htmlFrame, mermaidEl } = await import("../public/js/ui/content-renderers.js");
const kids = (el) => el._kids || [];
const walk = (el, out = []) => { for (const c of kids(el)) { out.push(c); walk(c, out); } return out; };
const markup = (el) => [el.innerHTML || "", ...kids(el).map(markup)].join("");

try {
  // ── markdown (T-153) ──
  {
    const html = markup(renderMarkdown("[wiki](https://en.wikipedia.org/wiki/A_(b)) and [x](javascript:alert(1))."));
    ok("a URL with balanced parentheses stays whole", html.includes('href="https://en.wikipedia.org/wiki/A_(b)"'));
    ok("a rejected link leaves no stray parenthesis", !/>x\)/.test(html) && /x\./.test(html.replace(/<[^>]+>/g, "")));
    const blank = renderMarkdown("| a |\n   \n| b |");
    ok("a whitespace-only line is not a table delimiter row", !walk(blank).some((n) => n.tag === "table"));
    const table = renderMarkdown("| a | b |\n|---|---|\n| x \\| y | `p\\|q` |");
    const tds = walk(table).filter((n) => n.tag === "td");
    ok("an escaped pipe stays in its cell", tds.length === 2 && /x \| y/.test(tds[0].innerHTML));
    ok("a pipe in a code span stays in its cell", /<code>p\|q<\/code>/.test(tds[1].innerHTML));
    const idsOf = (root) => walk(root).filter((n) => /^h\d$/.test(n.tag)).map((n) => n.id);
    ok("two documents get different heading ids when scoped", idsOf(renderMarkdown("# Same", "a"))[0] !== idsOf(renderMarkdown("# Same", "b"))[0] && idsOf(renderMarkdown("# Same"))[0] === "md-same");
  }

  // ── JSON (T-161) ──
  {
    const label = (root) => walk(root).find((n) => /ct-doc-meta/.test(n.className)) || {};
    const plain = renderJson('{"a":1,"b":[true,null]}');
    ok("plain JSON is reformatted and labelled Formatted", /Formatted/.test(walk(plain).map((n) => n.textContent).join("")));
    const big = renderJson('{"id":12345678901234567890}');
    const code = walk(big).find((n) => n.className === "ct-json-code");
    ok("a big integer is shown as written", code && code.textContent.includes("12345678901234567890") && /As written/.test(walk(big).map((n) => n.textContent).join("")));
    const dup = renderJson('{"a":1,"a":2}');
    ok("duplicate keys are not silently collapsed", walk(dup).find((n) => n.className === "ct-json-code").textContent.includes('"a":2') || /"a": ?2/.test(walk(dup).find((n) => n.className === "ct-json-code").textContent));
    ok("1.0 keeps its decimal", walk(renderJson('{"v":1.0}')).find((n) => n.className === "ct-json-code").textContent.includes("1.0"));
  }

  // ── renderer robustness (T-162, T-164) ──
  {
    let threw = false;
    try { renderTestResults({ failed: 1, tests: [null, { name: "x", status: "fail", message: "m" }, 7] }); } catch { threw = true; }
    ok("a null test entry no longer throws", !threw);
    const chart = renderChart({ type: "line", series: [{ values: Array.from({ length: 100000 }, (_, i) => i) }], x: Array.from({ length: 100000 }, (_, i) => String(i)) });
    ok("a huge series is bounded", walk(chart).filter((n) => n.tag === "circle").length <= 500);
    ok("the HTML preview frame has a title", htmlFrame().getAttribute("title") === "HTML preview");
    const ids = [];
    window.mermaid = { render: async (id) => { ids.push(id); return { svg: "<svg></svg>" }; } };
    mermaidEl("graph TD; A-->B"); mermaidEl("graph TD; A-->B"); await sleep(10);
    ok("the same diagram in two tabs gets two element ids", ids.length === 2 && ids[0] !== ids[1]);
    delete window.mermaid;
  }

  // ── theme colours (T-155) ──
  {
    const { allThemes, safeColour } = await import("../public/js/terminal-themes.js");
    store.applyEvent({ type: "config", config: { customThemes: [{ id: "evil", name: 'Evil "><img>', accent: 'red;" onmouseover="x', theme: { background: '#102030', foreground: 'url(javascript:1)', green: '#0f0" onload="x', red: "rgb(10, 20, 30)", blue: "hsl(210 50% 40%)" } }] } });
    const t = allThemes().find((x) => x.id === "evil");
    ok("a custom theme survives", !!t && t.theme.background === "#102030");
    ok("unsafe colour values are dropped", t && !("green" in t.theme) && t.theme.foreground !== "url(javascript:1)" && !/[";]/.test(t.accent));
    ok("plain colour functions are kept", t && t.theme.red === "rgb(10, 20, 30)" && t.theme.blue === "hsl(210 50% 40%)");
    ok("safeColour rejects non-strings and markup", typeof safeColour === "function" && safeColour(5) === undefined && safeColour("<x>") === undefined && safeColour("#abc") === "#abc");
  }

  // ── a plugin hotkey that fails does not become an unhandled rejection (T-172) ──
  {
    const hk = await import("../public/js/ui/hotkeys.js");
    const logged = []; const realError = console.error; console.error = (...a) => logged.push(a.join(" "));
    hk.registerHotkey("boom", "Ctrl+Alt+KeyQ", async () => { throw new Error("async boom"); });
    hk.registerHotkey("boom2", "Ctrl+Alt+KeyW", () => { throw new Error("sync boom"); });
    const press = (code) => dom.docFire("keydown", { code, key: code.slice(3).toLowerCase(), ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, target: document.body, preventDefault() {}, stopPropagation() {}, getModifierState() { return false; } });
    let leaked = false; try { press("KeyQ"); press("KeyW"); } catch { leaked = true; }
    await sleep(20);
    console.error = realError;
    ok("a rejecting and a throwing hotkey are both contained", !leaked && unhandled.length === 0 && logged.length === 2);
  }

  // ── plugin composition that becomes editable rebuilds its surface (T-174) ──
  {
    const panel = mk("div"); panel.id = "term-panel";
    store.applyEvent({ type: "session.created", sessionId: "A", provider: "shell", cwd: "/a", name: "alpha", live: true });
    store.select("A");
    const comp = await import("../public/js/ui/plugin-composition.js");
    comp.openPluginComposition("p", { state: "ready", draft: "hello" }, () => {});
    ok("starts as a read-only surface", document.querySelector(".pc-draft").tag === "div");
    comp.updatePluginComposition("p", { editable: true, draft: "hello" });
    const draft = document.querySelector(".pc-draft");
    ok("flipping to editable gives a textarea that shows the draft", draft.tag === "textarea" && draft.value === "hello" && document.querySelectorAll(".plugin-composition").length === 1);
    comp.closePluginComposition("p");
  }

  // ── history export: a lost socket releases the buttons (T-151) ──
  {
    const trigger = mk("button"); trigger.id = "th-history"; const term = mk("textarea");
    const { connectWs } = await import("../public/js/ws.js");
    const { initHistory } = await import("../public/js/ui/history.js");
    connectWs(); await sleep(10);
    initHistory(() => term);
    store.applyEvent({ type: "session.created", sessionId: "A", provider: "shell", cwd: "/a", name: "alpha", live: true }); store.select("A"); ws.clear(); trigger._fire("click", { detail: 1 }); await sleep(5);
    store.applyEvent({ type: "transcript.page.result", requestId: ws.last("transcript.page")?.requestId, query: ws.last("transcript.page")?.query, sessionId: "A", before: null, success: true, cursor: null, hasMore: false, turns: [{ ts: 1, role: "user", text: "q" }] });
    await sleep(5);
    const copy = document.querySelector(".hist-act");
    ws.clear(); copy._fire("click"); await sleep(5);
    ok("the export asked for a page and locked its button", !!ws.last("transcript.page") && copy.disabled === true);
    store.setConnected(false); await sleep(10);
    ok("losing the socket mid-export releases the button", copy.disabled === false);
    store.setConnected(true);
    // T-151 again: a page that never answers releases the buttons after the page timeout (shortened here).
    const realSet = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...rest) => realSet(fn, ms >= 10000 ? 5 : ms, ...rest);
    try {
      copy._fire("click"); await sleep(40);
      ok("an export page that never answers times out and releases the button", copy.disabled === false);
    } finally { globalThis.setTimeout = realSet; }
    // History's download menu answers Escape (T-152)
    const download = [...document.querySelectorAll(".hist-act")][1];
    download._fire("click", { detail: 0 }); await sleep(5);
    ok("the Download menu opened above the modal", !!document.querySelector(".menu"));
    let prevented = false;
    dom.docFire("keydown", { key: "Escape", preventDefault() { prevented = true; }, stopPropagation() {}, target: document.body });
    await sleep(5);
    ok("Escape closes the menu and leaves the dialog", !document.querySelector(".menu") && !!document.querySelector(".hist-modal") && prevented);
    dom.docFire("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {}, target: document.body });
    await sleep(250);
    ok("a second Escape closes the dialog", !document.querySelector(".hist-modal"));
  }

  // ── a resolved question's sticky toast goes away (T-156) ──
  {
    const { initPrompt } = await import("../public/js/ui/prompt.js");
    mk("div", "term-frame");
    initPrompt();
    store.applyEvent({ type: "session.created", sessionId: "B", provider: "shell", cwd: "/b", name: "beta", live: true });
    store.select("A");
    store.applyEvent({ type: "prompt.show", sessionId: "B", promptId: "q1", question: "ok?" });
    await sleep(10);
    ok("a background session's question raises a toast", !!document.getElementById("toast-prompt:q1"));
    store.applyEvent({ type: "prompt.resolved", promptId: "q1" });
    await sleep(500);
    ok("resolving it removes the toast", !document.getElementById("toast-prompt:q1"));
  }

  // ── settings: names, layout, lost requests (T-159, T-164, D-20) ──
  try {
    const { openSettings, closeSettings } = await import("../public/js/ui/settings.js");
    for (const id of ["settings-btn", "theme-btn"]) mk("button").id = id;
    openSettings(); await sleep(10);
    const switches = [...document.querySelectorAll(".set-switch")];
    ok("every toggle has an accessible name", switches.length > 0 && switches.every((s) => s.getAttribute("aria-label")));
    const dialog = document.querySelector(".set-modal");
    ok("Settings is a dialog", dialog.getAttribute("role") === "dialog" && dialog.getAttribute("aria-modal") === "true" && !!dialog.getAttribute("aria-label"));
    const nav = [...document.querySelectorAll(".set-nav-item, .set-nav-list button, .set-nav-list div")].find((n) => /Appearance/.test(n.textContent));
    nav._fire("click"); await sleep(5);
    const layout = document.querySelector('[data-sec="layout"]');
    ok("Appearance has a Layout section", !!layout);
    const phone = layout.querySelectorAll("button").find((b) => b.dataset.layout === "touch");
    phone._fire("click"); await sleep(5);
    ok("choosing Phone stores the override", localStorage.getItem("clideck.touchUiMode") === "touch");
    document.querySelector('[data-sec="layout"]').querySelectorAll("button").find((b) => b.dataset.layout === "auto")._fire("click");
    ok("choosing Auto clears it", localStorage.getItem("clideck.touchUiMode") === null);
    closeSettings();
  } catch (error) { fail++; console.log("  FAIL settings block threw: " + error.message); }

  // ── sidebar drag: a stranded drag is cleaned up (T-171) ──
  try {
    const drag = await import("../public/js/ui/drag.js");
    const list = mk("div"); list.id = "list";
    const group = mk("div", "project is-project", list); group.dataset.projectId = "p1";
    mk("div", "group-head", group);
    const rowsBox = mk("div", "rows", group);
    const row = mk("div", "row", rowsBox); row.dataset.id = "A";
    row._rect = { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 };
    row.cloneNode = (deep) => { const c = El_clone(row); return c; };
    function El_clone(el) { const n = document.createElement("div"); n.className = el.className; n.style = el.style; return n; }
    drag.initDrag(list);
    list._fire("pointerdown", { button: 0, target: row, clientX: 10, clientY: 10, pointerId: 1 });
    list._fire("pointermove", { target: row, clientX: 10, clientY: 60, pointerId: 1 });
    ok("a drag past the threshold shows its ghost", !!document.querySelector(".drag-ghost") || row._cls.has("dragging"));
    dom.winFire("pointerup", { pointerId: 1, clientX: 500, clientY: 500 });
    ok("a release outside the list ends the drag", !document.querySelector(".drag-ghost") && !row._cls.has("dragging"));
    ok("and the click it produced is swallowed once", drag.wasDragging() === true && drag.wasDragging() === false);
    list._fire("pointerdown", { button: 0, target: row, clientX: 10, clientY: 10, pointerId: 2 });
    list._fire("pointermove", { target: row, clientX: 10, clientY: 60, pointerId: 2 });
    dom.winFire("pointerup", { pointerId: 2, clientX: 500, clientY: 500 });
    await sleep(450);
    ok("a drag that produced no click does not swallow the next, unrelated click", drag.wasDragging() === false);
  } catch (error) { fail++; console.log("  FAIL drag block threw: " + error.message); }
} catch (error) {
  fail++; console.log("  FAIL (threw) " + (error && error.stack || error));
}
console.log(`\n${fail ? "✗" : "✓"} ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
