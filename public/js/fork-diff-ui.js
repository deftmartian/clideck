// Fork: the shared pieces of the Changes view and the `diff` content kind (clideck show --kind diff):
//   parsePatch()     a unified / git patch -> per-file records (headers, renames, modes, binary, hunks)
//   buildPatchBody() the fixed patch renderer: gutters, +/- rows, `\ No newline` notes, changed-word marks
//   paintPatchTokens() syntax colours for a patch body once the highlight bundle is available
//   fileCard()       the file section shell: status badge, name (rename as old -> new), counts, markers
//   noteCard()       the cards for binary / too large / mode-only / submodule files
// Plain DOM through h() from util.js, no npm imports, so the fake-DOM tests run it directly.
// Text goes in as textContent, never HTML: file names, hunk headers and code are untrusted. (util.h() takes HTML.)
export function t(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
import { h } from "./util.js";

// ── parsing ──────────────────────────────────────────────────────────────────────────────────────────────
const unquote = (value) => {
  if (value[0] !== '"') return value;
  const bytes = [];
  const body = value.slice(1, value.endsWith('"') ? -1 : undefined);
  const escapes = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") { bytes.push(...new TextEncoder().encode(body[i])); continue; }
    const next = body[i + 1];
    if (/[0-7]/.test(next)) { const octal = body.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0]; bytes.push(parseInt(octal, 8)); i += octal.length; }
    else if (next in escapes) { bytes.push(escapes[next]); i++; }
    else bytes.push(92);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
};
const strip = (path) => { const p = unquote(path.replace(/\t.*$/, "")); return p === "/dev/null" ? "" : p.replace(/^[ab]\//, ""); };
function gitHeaderNames(rest) {
  if (rest[0] === '"') { const m = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|\S.*)$/); if (m) return [strip(m[1]), strip(m[2])]; }
  for (let i = rest.indexOf(" b/"); i >= 0; i = rest.indexOf(" b/", i + 1)) {
    if (rest.slice(2, i) === rest.slice(i + 3)) return [rest.slice(2, i), rest.slice(i + 3)];
  }
  const i = rest.indexOf(" b/");
  return i > 0 ? [strip(rest.slice(0, i)), strip(rest.slice(i + 1))] : [strip(rest), strip(rest)];
}

// A patch is parsed with the hunk header's own line counts, so a removed line that reads `-- comment` (SQL, Lua, Haskell)
// is a deletion, not a file header, and a `\ No newline at end of file` marker belongs to the line before it.
export function parsePatch(source) {
  const lines = String(source == null ? "" : source).replace(/\r\n?/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const files = [];
  let file = null, hunk = null, oldLeft = 0, newLeft = 0, oldNo = 0, newNo = 0, binaryBlock = false;
  const start = (names) => {
    file = { oldPath: names ? names[0] : "", newPath: names ? names[1] : "", status: "M", binary: false, oldMode: "", newMode: "", similarity: 0, header: [], hunks: [], additions: 0, deletions: 0, sawNames: false };
    files.push(file); hunk = null; binaryBlock = false; return file;
  };
  const push = (kind, text) => {
    const line = { kind, text, o: kind === "add" ? 0 : oldNo, n: kind === "del" ? 0 : newNo };
    if (kind !== "add") oldNo++;
    if (kind !== "del") newNo++;
    hunk.lines.push(line);
    if (kind === "add") file.additions++; else if (kind === "del") file.deletions++;
    return line;
  };
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const inHunk = hunk && (oldLeft > 0 || newLeft > 0);
    if (inHunk) {
      if (raw[0] === "\\") { const last = hunk.lines.at(-1); if (last) last.noEol = true; continue; }
      const c = raw[0];
      if (c === "+" && newLeft > 0) { push("add", raw.slice(1)); newLeft--; continue; }
      else if (c === "-" && oldLeft > 0) { push("del", raw.slice(1)); oldLeft--; continue; }
      else if ((c === " " || raw === "") && oldLeft > 0 && newLeft > 0) { push("ctx", raw.slice(1)); oldLeft--; newLeft--; continue; }
      else { hunk = null; }   // counts ran out or the patch is malformed: read this line as a header again
    }
    if (hunk && !inHunk && raw[0] === "\\") { const last = hunk.lines.at(-1); if (last) last.noEol = true; continue; }
    if (raw.startsWith("diff --git ")) { start(gitHeaderNames(raw.slice(11))); file.header.push(raw); continue; }
    if (binaryBlock && !raw.startsWith("diff ")) continue;
    const m = raw.match(/^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+(.*)$/);
    if (m) {
      if (!file) start(null);
      oldNo = +m[1]; newNo = +m[3]; oldLeft = m[2] === undefined ? 1 : +m[2]; newLeft = m[4] === undefined ? 1 : +m[4];
      hunk = { header: raw, context: m[5].trim(), oldStart: oldNo, newStart: newNo, lines: [] }; file.hunks.push(hunk);
      continue;
    }
    if (raw.startsWith("--- ") && (!file || file.hunks.length || (index + 1 < lines.length && lines[index + 1].startsWith("+++ ")))) {
      if (!file || file.hunks.length || file.sawNames) start(null);
      file.sawNames = true;
      const name = strip(raw.slice(4));
      if (!file.header.length || !file.oldPath) file.oldPath = name || file.oldPath;
      if (!name) file.status = "A";
      file.header.push(raw); continue;
    }
    if (raw.startsWith("+++ ") && file && !file.hunks.length) {
      const name = strip(raw.slice(4));
      file.newPath = name || file.newPath; if (!name) file.status = "D";
      file.header.push(raw); continue;
    }
    if (!file) { if (/^(Index: |=+$|index |old mode |new mode )/.test(raw)) start(null); else continue; }
    file.header.push(raw);
    let g;
    if ((g = raw.match(/^old mode (\d+)/))) file.oldMode = g[1];
    else if ((g = raw.match(/^new mode (\d+)/))) file.newMode = g[1];
    else if ((g = raw.match(/^new file mode (\d+)/))) { file.status = "A"; file.newMode = g[1]; }
    else if ((g = raw.match(/^deleted file mode (\d+)/))) { file.status = "D"; file.oldMode = g[1]; }
    else if ((g = raw.match(/^similarity index (\d+)%/))) file.similarity = +g[1];
    else if ((g = raw.match(/^rename from (.*)$/))) { file.status = "R"; file.oldPath = unquote(g[1]); }
    else if ((g = raw.match(/^rename to (.*)$/))) { file.status = "R"; file.newPath = unquote(g[1]); }
    else if ((g = raw.match(/^copy from (.*)$/))) { file.status = "C"; file.oldPath = unquote(g[1]); }
    else if ((g = raw.match(/^copy to (.*)$/))) { file.status = "C"; file.newPath = unquote(g[1]); }
    else if (/^Binary files .* differ$/.test(raw)) file.binary = true;
    else if (/^GIT binary patch/.test(raw)) { file.binary = true; binaryBlock = true; }
  }
  for (const item of files) {
    item.name = item.newPath || item.oldPath;
    if (!item.oldPath && item.status === "M") item.status = "A";
    if (item.status === "M" && !item.newPath && item.oldPath) item.status = "D";
    if (item.status === "R" && item.oldPath === item.newPath) item.status = "M";
  }
  return files.filter((item) => item.hunks.length || item.binary || item.status !== "M" || item.oldMode || item.newMode || item.header.length);
}

// ── badges, names, cards ─────────────────────────────────────────────────────────────────────────────────
export const STATUS = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed", U: "Unmerged (conflict)", "?": "Untracked" };
export const badge = (status) => {
  const el = t("span", "chg-badge chg-s-" + (status === "?" ? "new" : status), status);
  el.title = STATUS[status] || status; el.setAttribute("aria-label", STATUS[status] || status);
  return el;
};
export function nameNode(path) {
  const slash = path.lastIndexOf("/");
  const wrap = t("span", "chg-name");
  if (slash >= 0) wrap.append(t("span", "chg-dir", path.slice(0, slash + 1)));
  wrap.append(t("b", "", path.slice(slash + 1)));
  return wrap;
}
export function nameFor(file) {
  if (!file.oldPath || file.oldPath === file.path) return nameNode(file.path);
  const wrap = t("span", "chg-name chg-rename");
  wrap.append(nameNode(file.oldPath), t("span", "chg-arrow", "→"), nameNode(file.path));
  return wrap;
}
// `binary` and `modeOnly` have no line counts to show: say what the file is instead of "+0 −0".
// what a file's counts cell shows: a binary file or a mode-only change has no lines to count
export const countOptions = (meta) => ({ unknown: !!meta.countsUnknown, binary: !!meta.binary, modeOnly: !meta.binary && !meta.additions && !meta.deletions && !!meta.mode && meta.status === "M" });
export function counts(additions, deletions, { unknown = false, binary = false, modeOnly = false } = {}) {
  const wrap = t("span", "chg-counts");
  if (binary) { wrap.append(t("span", "chg-dim", "binary")); return wrap; }
  if (modeOnly) { wrap.append(t("span", "chg-dim", "mode")); return wrap; }
  if (unknown) { wrap.append(t("span", "chg-dim", "–")); return wrap; }
  wrap.append(t("span", "chg-add", "+" + additions), t("span", "chg-del", "−" + deletions));
  return wrap;
}
export const MARKS = { staged: "staged", unstaged: "unstaged", untracked: "new", conflict: "conflict", committed: "committed" };
export function marks(flags, short = false) {
  const wrap = t("span", "chg-marks");
  for (const key of Object.keys(MARKS)) {
    if (!flags || !flags[key]) continue;
    const chip = t("span", "chg-mark chg-m-" + key, short ? "" : MARKS[key]);
    chip.title = MARKS[key]; if (short) chip.setAttribute("aria-label", MARKS[key]);
    wrap.append(chip);
  }
  return wrap;
}
const CHEVRON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

// The section shell. `meta`: { path, oldPath, status, additions, deletions, flags, mode, countsUnknown }.
// repaint(meta) refreshes the header in place (counts, markers) without touching the body.
export function fileCard(meta, { open = true, onToggle } = {}) {
  const el = t("section", "chg-file"); el.dataset.path = meta.path;
  const head = t("header", "chg-fhead");
  const toggle = h("button", "chg-toggle", CHEVRON); toggle.type = "button";
  toggle.setAttribute("aria-label", "Toggle " + meta.path);
  const title = t("span", "chg-title");
  const right = t("span", "chg-fright");
  const updated = t("span", "chg-updated", "Updated"); updated.hidden = true; updated.title = "This file changed while you were looking";
  head.append(toggle, title, right);
  const repaint = (next) => {
    el.dataset.path = next.path;
    title.replaceChildren(badge(next.status), nameFor(next));
    right.replaceChildren(updated);
    if (next.mode) right.append(t("span", "chg-mode", next.mode[0] + " \u2192 " + next.mode[1]));
    right.append(marks(next.flags), counts(next.additions || 0, next.deletions || 0, countOptions(next)));
    toggle.setAttribute("aria-label", "Toggle " + next.path);
  };
  repaint(meta);
  const body = t("div", "chg-fbody");
  el.append(head, body);
  const set = (value) => { el.classList.toggle("collapsed", !value); toggle.setAttribute("aria-expanded", String(!!value)); body.hidden = !value; };
  set(open);
  const flip = () => { const next = el.classList.contains("collapsed"); set(next); if (onToggle) onToggle(next); };
  head.addEventListener("click", () => flip());
  return { el, head, body, updated, set, repaint, isOpen: () => !el.classList.contains("collapsed") };
}

// A one-line explanation instead of a body.
export function noteCard(title, lines = []) {
  const box = t("div", "chg-note");
  box.append(t("b", "", title));
  for (const line of lines) box.append(t("span", "", line));
  return box;
}

export const bytesLabel = (n) => (n == null ? "" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(1) + " MiB");

// ── the fixed patch renderer ─────────────────────────────────────────────────────────────────────────────
// Changed-word marks for a 1:1 run of deleted and added lines: everything between the shared prefix and suffix.
function wordMarks(lines) {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") { i++; continue; }
    let d = i; while (d < lines.length && lines[d].kind === "del") d++;
    let a = d; while (a < lines.length && lines[a].kind === "add") a++;
    if (a - d === d - i) {
      for (let k = 0; k < d - i; k++) {
        const x = lines[i + k], y = lines[d + k];
        if (x.text.length > 400 || y.text.length > 400 || x.text === y.text) continue;
        let p = 0; const max = Math.min(x.text.length, y.text.length);
        while (p < max && x.text[p] === y.text[p]) p++;
        let s = 0;
        while (s < max - p && x.text[x.text.length - 1 - s] === y.text[y.text.length - 1 - s]) s++;
        x.mark = [p, x.text.length - s]; y.mark = [p, y.text.length - s];
      }
    }
    i = Math.max(a, i + 1);
  }
}

// Writes `tokens` ([text, class] pairs) into `el`, wrapping the range `mark` in a changed-word span.
export function paintTokens(el, tokens, mark) {
  el.textContent = "";
  let at = 0;
  const piece = (text, cls, marked) => {
    if (!text) return;
    if (!cls && !marked) { el.append(document.createTextNode(text)); return; }
    el.append(t("span", (cls || "") + (marked ? " chg-word" : ""), text));
  };
  for (const [text, cls] of tokens) {
    const end = at + text.length;
    if (!mark || mark[1] <= at || mark[0] >= end) piece(text, cls, false);
    else {
      const a = Math.max(mark[0], at) - at, b = Math.min(mark[1], end) - at;
      piece(text.slice(0, a), cls, false); piece(text.slice(a, b), cls, true); piece(text.slice(b), cls, false);
    }
    at = end;
  }
}

// One file's hunks as rows. Each line object keeps its code element (`line.code`), so tokens can be painted later.
export function buildPatchBody(file) {
  const body = t("div", "chg-patch");
  const grid = t("div", "chg-grid"); grid.setAttribute("role", "table"); body.append(grid);
  if (!file.hunks.length) return body;
  for (const hunk of file.hunks) {
    wordMarks(hunk.lines);
    const head = t("div", "chg-prow chg-hunk"); head.dataset.hunk = "1";
    head.append(t("span", "chg-g"), t("span", "chg-g"), t("span", "chg-c", hunk.header));
    grid.append(head);
    for (const line of hunk.lines) {
      const row = t("div", "chg-prow chg-p-" + line.kind);
      const code = t("span", "chg-c");
      paintTokens(code, [[line.text || "", ""]], line.mark);
      row.append(t("span", "chg-g", line.o ? String(line.o) : ""), t("span", "chg-g", line.n ? String(line.n) : ""), code);
      line.code = code; line.row = row;
      grid.append(row);
      if (line.noEol) grid.append(t("div", "chg-prow chg-p-meta", "↵ No newline at end of file"));
    }
  }
  return body;
}

// Colours the rows with a highlighter: `highlight(name, [oldSnippet, newSnippet, ...])` -> per snippet, per line, tokens.
// Deleted lines take the old side's tokens, added and context lines the new side's, hunk by hunk.
export async function paintPatchTokens(file, highlight) {
  const name = file.name || file.newPath || file.oldPath;
  const jobs = [];
  for (const hunk of file.hunks) {
    if (hunk.lines.length > 4000) continue;
    jobs.push(hunk.lines.filter((l) => l.kind !== "add").map((l) => l.text).join("\n"), hunk.lines.filter((l) => l.kind !== "del").map((l) => l.text).join("\n"));
  }
  const result = jobs.length ? await highlight(name, jobs) : null;
  if (!result) return false;
  let slot = 0;
  for (const hunk of file.hunks) {
    if (hunk.lines.length > 4000) continue;
    const oldTokens = result[slot++], newTokens = result[slot++];
    let o = 0, n = 0;
    for (const line of hunk.lines) {
      const tokens = line.kind === "del" ? oldTokens[o] : newTokens[n];
      if (line.kind !== "add") o++;
      if (line.kind !== "del") n++;
      if (tokens && line.code) paintTokens(line.code, tokens.length ? tokens : [["", ""]], line.mark);
    }
  }
  return true;
}
