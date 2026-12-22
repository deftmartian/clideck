// IT — the dock and tab-group fixes of the client-ui-fixes batch that need the real dock or controller:
// T-154 (a plugin viewer's icon is never markup), the roving tabindex on the strips the dock really builds, and
// T-167 (a drop on a merged column lands in the group that column shows).
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
globalThis.location = { href: "http://localhost/" };
for (const id of ["pane-tabs", "pane-body"]) { const e = document.createElement("div"); e.id = id; document.body.appendChild(e); }
const body = document.getElementById("pane-body"), terminal = document.createElement("div"); terminal.id = "term-panel"; body.appendChild(terminal);
globalThis.fetch = async () => ({ ok: true, text: async () => "# Doc", json: async () => ({}) });
const { store } = await import("../public/js/store.js");
const { initContentDock, presentInDock } = await import("../public/js/ui/content-dock.js");
const { registerPluginViewer } = await import("../public/js/ui/viewer-registry.js");
const checks = [];
const ok = (name, pass) => { checks.push([name, !!pass]); console.log((pass ? "  ok   " : "  FAIL ") + name); };
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const markup = (el) => [el.innerHTML || "", ...(el._kids || []).filter((k) => k._kids).map(markup)].join("");

store.applyEvent({ type: "session.created", sessionId: "S", provider: "shell", live: true, cwd: "/tmp" });
initContentDock();
registerPluginViewer("sample", { kind: "report", src: "/plugins/sample/public/viewer.html", icon: "<img src=x onerror=1>" });
presentInDock({ sessionId: "S", contentId: "plain", kind: "markdown", name: "plain.md", url: "/content/plain" });
presentInDock({ sessionId: "S", contentId: "rep", kind: "sample/report", name: "rep", url: "/content/rep" });
await tick();

// T-154
{
  const tab = document.querySelectorAll(".cd-tab").find((t) => t.dataset.itemId === "rep");
  ok("a plugin viewer's icon text is never written as markup", tab && !/<img|onerror/i.test(markup(tab.querySelector(".cd-tab-ic"))));
}

// the strips the dock really builds
{
  const tabs = document.querySelectorAll(".cd-tab");
  const on = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
  ok("the dock's strip has exactly one tab stop, on the selected tab", on.length === 1 && tabs.filter((t) => t.tabIndex === 0).length === 1 && on[0].tabIndex === 0);
  ok("the close buttons are not tab stops", tabs.every((t) => { const x = t.querySelector(".cd-tab-x"); return !x || x.tabIndex === -1; }) && tabs.some((t) => t.querySelector(".cd-tab-x")));
  const term = tabs.find((t) => t._cls.has("cd-tab-term"));
  term._fire("click"); await tick();
  const after = document.querySelectorAll(".cd-tab");
  ok("selecting another tab moves the tab stop to it", after.filter((t) => t.tabIndex === 0).length === 1 && after.find((t) => t.tabIndex === 0)._cls.has("cd-tab-term"));
}

// T-167: the drop lands in the group the merged column shows
{
  const { createCrossDragController } = await import("../public/js/groups/drag.js");
  const { TERMINAL_TAB } = await import("../public/js/groups/model.js");
  const rectOf = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b, width: r - l, height: b - t });
  const mkEl = (cls, rect) => { const e = document.createElement("div"); e.className = cls; e._rect = rect; document.body.appendChild(e); return e; };
  const entry = { groups: [{ at: 1 }, { at: 2 }, { at: 3 }], items: [{ id: "a", group: 0 }, { id: "b", group: 1 }, { id: "c", group: 2 }], termGroup: 0, focus: 1 };
  let view = [{ groups: [0] }, { groups: [1] }, { groups: [2] }];
  const strips = [mkEl("s0", rectOf(0, 0, 300, 30)), mkEl("s1", rectOf(300, 0, 600, 30)), mkEl("s2", rectOf(600, 0, 900, 30))];
  const bodyEl = mkEl("body", rectOf(0, 0, 900, 600));
  const tab = document.createElement("div"); tab.className = "cd-tab"; tab.dataset.itemId = "a"; strips[0].appendChild(tab);
  const moves = [];
  const ctl = createCrossDragController({
    isMobile: () => false, cap: () => 3, viewEntry: () => entry, view: () => view, grouped: () => true, strips: () => strips,
    tabsEl: () => strips[0], bodyEl: () => bodyEl, moveTab: (...args) => moves.push(args),
  });
  ok("a drag starts with three displayed columns", ctl.escapeTabDrag({ id: "a", tab, pointerId: 1, x: 10, y: 10, pointerType: "mouse" }) === true);
  // the window narrows mid-drag: columns 1 and 2 now share one displayed column, showing group 2 (the most recent)
  view = [{ groups: [0] }, { groups: [1, 2] }]; entry.focus = 2;
  window._on.pointermove?.forEach((fn) => fn({ pointerId: 1, clientX: 450, clientY: 300, preventDefault() {} }));
  window._on.pointerup?.forEach((fn) => fn({ pointerId: 1, clientX: 450, clientY: 300, preventDefault() {} }));
  ok("the drop on the merged column reaches the group that column shows, not its display index", moves.length === 1 && moves[0][2] === 2);
}

if (checks.some(([, pass]) => !pass)) process.exitCode = 1;
else console.log(`\n${checks.length}/${checks.length} dock fix checks passed`);
