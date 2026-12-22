// IT — the folder picker shows engine text (list errors quote the path, entry names are filenames) as text only.
// A directory named like an HTML tag must never become an element.
import { installFakeDom, installFakeWs } from "./fakedom.mjs";
installFakeDom();
installFakeWs();

const { store } = await import("../public/js/store.js");
const { openFolderPicker } = await import("../public/js/ui/folder-picker.js");

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log("  ok   " + n); } else { fail++; console.log("  FAIL " + n); } };
const walk = (el, out = []) => { out.push(el); for (const c of el._kids || []) walk(c, out); return out; };
const hostile = '<img src=x onerror="window.__xss=1">';
const bad = (root) => walk(root).filter((e) => e.innerHTML && /<\s*(img|script|iframe)/i.test(e.innerHTML.replace(/<svg[^]*?<\/svg>/g, "")) ||
  Object.keys(e._attrs || {}).some((k) => k.startsWith("on")));

try {
  openFolderPicker("/tmp/" + hostile);
  const overlay = document.body._kids.find((e) => e.className && e.className.includes("fp-overlay"));
  ok("picker opened", !!overlay);
  const reqPath = "/tmp/" + hostile;

  store.applyEvent({ type: "dirs.list.result", path: reqPath, success: false, error: `ENOENT: no such directory '${reqPath}'` });
  const err = walk(overlay).find((e) => e.className === "fp-error");
  ok("the error is shown", !!err);
  ok("the error text is literal, tags included", err.textContent.includes(hostile));
  ok("no markup injected by the error", !err.innerHTML && bad(overlay).length === 0);

  store.applyEvent({ type: "dirs.list.result", path: reqPath, success: true, resolvedPath: reqPath, entries: [{ name: hostile, hidden: false }] });
  const names = walk(overlay).filter((e) => e.className === "fp-name");
  ok("a hostile entry name is literal text", names.some((e) => e.textContent === hostile));
  ok("no markup injected by listing or path", bad(overlay).length === 0);

  console.log(`\n${fail === 0 ? "✓" : "✗"} ${pass} passed, ${fail} failed`);
} catch (e) { console.log("THREW", e && e.stack || e); fail++; }
process.exit(fail === 0 ? 0 : 1);
