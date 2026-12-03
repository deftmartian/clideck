// Fake-DOM UI integration tests for audit fixes in attachments, drafts, clipboard paste exclusion, and Files UI.
import { installFakeDom } from "./fakedom.mjs";

const dom = installFakeDom();
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? " [" + extra + "]" : "")); }
};

// Stubs for image preview creation, URL.createObjectURL/revokeObjectURL, XMLHttpRequest, and fetch.
const createdUrls = [];
const revokedUrls = [];
globalThis.URL.createObjectURL = (blob) => {
  const u = `blob:test/${createdUrls.length + 1}`;
  createdUrls.push({ u, blob });
  return u;
};
globalThis.URL.revokeObjectURL = (u) => { revokedUrls.push(u); };
globalThis.File = class File extends Blob {
  constructor(parts, name, opts = {}) { super(parts, opts); this.name = name; }
};
globalThis.createImageBitmap = async () => ({ width: 32, height: 32, close() {} });
const origCreateElement = document.createElement.bind(document);
document.createElement = (tag) => {
  const el = origCreateElement(tag);
  if (String(tag).toLowerCase() === "canvas") {
    el.getContext = () => ({ drawImage() {} });
    el.toBlob = (cb, type = "image/png") => cb(new Blob(["thumb"], { type }));
  }
  return el;
};

const xhrs = [];
globalThis.XMLHttpRequest = class MockXHR {
  constructor() { this.upload = {}; this.headers = {}; this.status = 200; this.responseText = ""; xhrs.push(this); }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(body) { this.body = body; }
  abort() { this.aborted = true; }
  succeed(json) { this.status = 200; this.responseText = JSON.stringify(json); this.onload?.(); }
  progress(loaded, total) { this.upload.onprogress?.({ lengthComputable: true, loaded, total }); }
};

// Build required DOM scaffold.
const rp = document.createElement("div"); rp.id = "rp";
const termHead = document.createElement("div"); termHead.id = "term-head";
const thActions = document.createElement("div"); thActions.className = "th-actions";
const thFiles = document.createElement("button"); thFiles.id = "th-files";
thActions.append(thFiles);
termHead.append(thActions);
const paneTabs = document.createElement("div"); paneTabs.id = "pane-tabs";
const paneBody = document.createElement("div"); paneBody.id = "pane-body";
const termPanel = document.createElement("div"); termPanel.id = "term-panel";
const termEl = document.createElement("div"); termEl.id = "term";
const draftHost = document.createElement("div"); draftHost.className = "terminal-draft";
const draftContent = document.createElement("div"); draftContent.className = "pc-content";
draftHost.append(draftContent);
const sideTerm = document.createElement("div"); sideTerm.className = "side-term";
const sideInput = document.createElement("div"); sideTerm.append(sideInput);
const filesBox = document.createElement("div"); filesBox.className = "files-workspace files-stub";
const filesInput = document.createElement("div"); filesBox.append(filesInput);
termPanel.append(termEl, draftHost);
paneBody.append(termPanel, sideTerm, filesBox);
const picker = document.createElement("input"); picker.id = "mobile-composer-file"; picker.type = "file"; picker.files = [];
const attachBtn = document.createElement("button"); attachBtn.id = "mobile-composer-attach";
rp.append(termHead, paneTabs, paneBody, picker, attachBtn);
document.body.append(rp);

const { store } = await import("../public/js/store.js");
const { initContentDock } = await import("../public/js/ui/content-dock.js");
const { setDraft, getDraft } = await import("../public/js/ui/terminal-draft.js");
const { stageFiles } = await import("../public/js/ui/attachments.js");
const { initClipboard } = await import("../public/js/fork-clipboard.js");
const { initFiles } = await import("../public/js/ui/files.js");

initContentDock();
initClipboard();
initFiles();

try {
  // 1. Live session setup
  store.applyEvent({ type: "session.created", sessionId: "S1", provider: "claude-code", cwd: "/proj", name: "Alpha", live: true, pid: 10 });
  store.select("S1");
  const session = store.sessions.get("S1");

  // 2. Attachment tray in-place DOM reconciliation (preserves focused Remove button & <img> node identity)
  const file1 = new File(["hello"], "shot.png", { type: "image/png" });
  const stagePromise = stageFiles(session, [file1]);
  await new Promise((r) => setTimeout(r, 15));
  const tray = document.querySelector(".attachment-tray");
  const itemBefore = tray?.querySelector(".attachment-item");
  const imgBefore = tray?.querySelector("img");
  const removeBtn = tray?.querySelector("button");
  ok("attachment tray renders item with preview image and remove button", !!(itemBefore && imgBefore && removeBtn));
  if (removeBtn) document.activeElement = removeBtn;

  // Keystroke into draft + XHR progress tick must NOT replace DOM nodes or drop focus
  setDraft("S1", "typing a prompt");
  xhrs.at(-1)?.progress(2, 5);
  ok("keystroke and upload progress keep exact attachment item DOM node", tray?.querySelector(".attachment-item") === itemBefore);
  ok("keystroke and upload progress keep exact <img> node identity", tray?.querySelector("img") === imgBefore);
  ok("keystroke and upload progress keep Remove button focused", document.activeElement === removeBtn);

  // Finish upload
  xhrs.at(-1)?.succeed({ path: "/tmp/shot.png", nativeImage: true });
  await stagePromise;
  ok("completed upload keeps exact item node and marks attachment ready",
    tray?.querySelector(".attachment-item") === itemBefore && getDraft("S1").attachments[0]?.status === "ready");

  // 3. Global paste exclusion in .side-term and .files-workspace
  const makePaste = (target) => {
    const pasted = new File(["x"], "clip.png", { type: "image/png" });
    let prevented = false;
    return {
      target,
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", getAsFile: () => pasted }],
      },
      preventDefault() { prevented = true; },
      stopImmediatePropagation() {},
      get prevented() { return prevented; },
    };
  };
  const beforeCount = getDraft("S1").attachments.length;
  const sidePaste = makePaste(sideInput);
  dom.docFire("paste", sidePaste);
  ok("paste inside .side-term is NOT intercepted into agent draft", !sidePaste.prevented && getDraft("S1").attachments.length === beforeCount);

  const filesPaste = makePaste(filesInput);
  dom.docFire("paste", filesPaste);
  ok("paste inside .files-workspace is NOT intercepted into agent draft", !filesPaste.prevented && getDraft("S1").attachments.length === beforeCount);

  const termPaste = makePaste(termEl);
  dom.docFire("paste", termPaste);
  ok("control: paste inside #term IS intercepted into agent draft", termPaste.prevented && getDraft("S1").attachments.length === beforeCount + 1);

  // 4. Draft cleanup on session:remove (clears draft, revokes Blob URL, removes localStorage entry)
  const storageKey = "clideck.draft.v2:S1";
  ok("draft persisted to localStorage before removal", localStorage.getItem(storageKey) !== null);
  const blobBefore = createdUrls[0]?.u;
  store.applyEvent({ type: "session.closed", sessionId: "S1" });
  ok("session:remove removes localStorage draft entry", localStorage.getItem(storageKey) === null);
  ok("session:remove revokes preview Blob URL", Boolean(blobBefore && revokedUrls.includes(blobBefore)));
  ok("session:remove clears in-memory draft and attachments", getDraft("S1").draft === "" && getDraft("S1").attachments.length === 0);

  // 5. Files UI busy-lock during reloadAfterMutation and closeEditor guard while saving
  store.setConnected(true);
  store.applyEvent({ type: "session.created", sessionId: "S2", provider: "claude-code", cwd: "/proj", name: "Beta", live: true, pid: 11 });
  store.select("S2");
  let resolveSave, resolveReload;
  let listCount = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    if (body.action === "list") {
      listCount += 1;
      if (listCount === 2) {
        await new Promise((r) => { resolveReload = r; });
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          path: "/proj",
          parent: "/",
          truncated: false,
          entries: [{ name: "a.txt", path: "/proj/a.txt", kind: "file", size: 5, mtimeMs: 1 }],
        }),
      };
    }
    if (body.action === "read") {
      return { ok: true, json: async () => ({ ok: true, path: "/proj/a.txt", text: "hello", revision: "r1", eol: "\n" }) };
    }
    if (body.action === "save") {
      await new Promise((r) => { resolveSave = r; });
      return { ok: true, json: async () => ({ ok: true, path: "/proj/a.txt", revision: "r2" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };

  // Click header Files button to mount real Files workspace
  const filesBtn = document.getElementById("th-files");
  ok("Files header button mounted", !!filesBtn);
  filesBtn._fire("click");
  await new Promise((r) => setTimeout(r, 15));
  const ws = [...paneBody.querySelectorAll(".files-workspace")].find((n) => !n._cls.has("files-stub"));
  ok("Files workspace rendered with listing", !!ws && listCount === 1);

  // Open editor on a.txt
  const row = ws.querySelector(".files-row");
  row?._fire("click");
  const editBtn = [...ws.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Edit text");
  editBtn?._fire("click");
  await new Promise((r) => setTimeout(r, 15));
  const editor = ws.querySelector(".files-editor");
  const textarea = editor?.querySelector("textarea");
  const saveBtn = [...(editor?.querySelectorAll("button") || [])].find((b) => b.getAttribute("aria-label") === "Save");
  const closeEditBtn = [...(editor?.querySelectorAll("button") || [])].find((b) => b.getAttribute("aria-label") === "Close editor");
  ok("Files editor opened on a.txt", !!(editor && !editor.hidden && textarea && saveBtn && closeEditBtn));

  // Trigger Save (in-flight): busy stays true, Close editor and _beforeClose are blocked
  textarea.value = "hello updated";
  saveBtn._fire("click");
  await Promise.resolve();
  ok("Files stays busy while saveText() is in flight", ws._cls.has("files-busy") && saveBtn.disabled === true && closeEditBtn.disabled === true);
  closeEditBtn._fire("click");
  ok("Close editor is blocked while saveText() is in flight", editor.hidden === false);
  ok("_beforeClose returns false while busy", ws._beforeClose() === false);

  // Finish saveText -> busy clears cleanly
  resolveSave();
  await new Promise((r) => setTimeout(r, 15));
  ok("busy clears after saveText completes", !ws._cls.has("files-busy"));

  // Trigger Delete -> enters reloadAfterMutation (2nd list call) where busy MUST stay true
  globalThis.prompt = () => "a.txt";
  const delBtn = [...ws.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Delete");
  delBtn?._fire("click");
  await new Promise((r) => setTimeout(r, 15));
  ok("reloadAfterMutation keeps busy=true while list reload is in flight",
    listCount === 2 && ws._cls.has("files-busy") && ws._beforeClose() === false);

  resolveReload();
  await new Promise((r) => setTimeout(r, 15));
  ok("busy clears cleanly after reloadAfterMutation completes", !ws._cls.has("files-busy"));

  console.log(`\n${fail === 0 ? "✓" : "✗"} ${pass} passed, ${fail} failed`);
} catch (error) {
  console.log("THREW", error?.stack || error);
  fail++;
}
process.exit(fail === 0 ? 0 : 1);
