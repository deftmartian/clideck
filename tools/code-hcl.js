// A small HCL tokenizer for Terraform / OpenTofu (.tf, .tfvars, .hcl, .tofu). There is no HCL mode in
// @codemirror/language-data, so these files used to open as plain text. Like tools/code-shell.js it keeps a stack of
// open frames (quoted string, `${ }` / `%{ }` interpolation, heredoc body, `{ }` block, `{ }` object, `( )`, `[ ]`),
// copied per line. Token names are mapped to Lezer tags by `tokenTable`, so the code palette colours them.
//   - block types at the start of a statement are keywords; `name =` is an attribute key; block labels are strings
//     (or declared names when bare); `ident(` is a function; `var.` `local.` `module.` `data.` ... roots are
//     namespaces; `for` `in` `if` are control keywords; type constructors (`list(string)`) are type names.
//   - quoted strings and heredocs hold `${ ... }` and `%{ ... }` expressions, nested; `$${` and `%%{` are escapes.
//   - state stays bounded: nesting is capped, an unterminated quoted string ends with its line, and a heredoc ends at
//     its tag (or the end of the file).
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

export const tokenTable = {
  keyword: t.keyword,
  key: t.definition(t.propertyName),
  label: t.definition(t.variableName),
  func: t.function(t.variableName),
  ns: t.namespace,
  ctl: t.controlKeyword,
  type: t.typeName,
  str: t.string,
  note: t.comment,
  num: t.number,
  bool: t.bool,
  nul: t.null,
  tpl: t.punctuation,
  heredoc: t.meta,
  punct: t.punctuation,
  op: t.operator,
};

const MAX_DEPTH = 64;
const NAMESPACES = new Set(["var", "local", "module", "data", "each", "count", "self", "path", "terraform"]);
const TYPES = new Set(["string", "number", "bool", "any", "list", "map", "set", "object", "tuple"]);
const CONTROL = new Set(["for", "in", "if"]);
const DIRECTIVE_WORDS = new Set(["else", "endif", "endfor", "elseif"]);
const IDENT = /^[A-Za-z_][\w-]*(?:::[A-Za-z_][\w-]*)*/;

const kindOf = (frame) => (frame === undefined ? "root" : typeof frame === "string" ? frame : frame.k);
const bodyKind = (kind) => kind === "root" || kind === "block";

export const hclMode = {
  startState: () => ({ stack: [], over: 0, stmt: true, kp: true, label: false, cmt: false }),
  copyState: (s) => ({ ...s, stack: s.stack.slice() }),
  token(stream, state) {
    const stack = state.stack;
    // A frame that cannot be pushed (the stack is at its cap) is counted, so its closer is not matched to another frame.
    const open = (frame) => { if (stack.length >= MAX_DEPTH) { state.over++; return false; } stack.push(frame); return true; };
    const close = (kind) => { if (state.over > 0) state.over--; else if (kindOf(stack[stack.length - 1]) === kind) stack.pop(); };
    if (stream.sol()) {
      const line = stream.string;
      let hd = -1;
      if (!state.cmt) {   // a block comment hides the line: no heredoc tag or string can start or end in it
        for (let i = stack.length - 1; i >= 0; i--) if (kindOf(stack[i]) === "hd") { hd = i; break; }
        if (hd >= 0) {
          const { tag, strip } = stack[hd];
          if ((strip ? line.trim() : line) === tag) { stack.length = hd; state.over = 0; stream.skipToEnd(); return "heredoc"; }
        }
        // A quoted string never reaches across a line: drop it, and whatever was open inside it.
        for (let i = hd + 1; i < stack.length; i++) if (stack[i] === "str") { stack.length = i; state.over = 0; break; }
      }
      const kind = kindOf(stack[stack.length - 1]);
      state.stmt = bodyKind(kind);
      state.kp = bodyKind(kind) || kind === "obj";
      state.label = false;
    }
    if (state.cmt) {
      if (!stream.skipTo("*/")) stream.skipToEnd(); else { stream.match("*/"); state.cmt = false; }
      return "note";
    }
    const top = kindOf(stack[stack.length - 1]);

    // Text frames: a quoted string and a heredoc body, both with ${ } and %{ } inside.
    if (top === "str" || top === "hd") {
      if (top === "str" && stream.eat('"')) { stack.pop(); return "str"; }
      if (stream.match(/^(?:\$\$|%%)\{/)) return "str";
      if (stream.match(/^[$%]\{/)) {
        if (stack.length < MAX_DEPTH) { stack.push(stream.current()[0] === "%" ? "dir" : "interp"); state.kp = false; return "tpl"; }
        return "str";
      }
      if (top === "str" && stream.match(/^\\[\s\S]?/)) return "str";
      if (stream.match(top === "str" ? /^[^"$%\\]+/ : /^[^$%]+/) || stream.next()) return "str";
    }

    if (stream.eatSpace()) return null;
    if (stream.match("/*")) { state.cmt = true; if (!stream.skipTo("*/")) stream.skipToEnd(); else { stream.match("*/"); state.cmt = false; } return "note"; }
    if (stream.peek() === "#" || stream.match("//", false)) { stream.skipToEnd(); return "note"; }

    const ch = stream.peek();
    if (ch === '"') {
      stream.next(); state.stmt = false; state.kp = false;
      if (stack.length >= MAX_DEPTH) { stream.match(/^(?:[^"\\]|\\.)*"?/); return "str"; }   // too deep to track: one pass
      stack.push("str");
      return "str";
    }
    const heredoc = stream.match(/^<<(-?)([A-Za-z_][\w-]*)/);
    if (heredoc) {
      state.stmt = false; state.kp = false;
      if (stack.length < MAX_DEPTH) stack.push({ k: "hd", tag: heredoc[2], strip: heredoc[1] === "-" });
      return "heredoc";
    }
    if (stream.match(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) { state.stmt = false; state.kp = false; return "num"; }

    if (ch === "{") {
      stream.next();
      const block = state.label && bodyKind(top);
      if (open(block ? "block" : "obj")) { state.stmt = block; state.kp = true; } else { state.stmt = false; state.kp = false; }
      state.label = false;
      return "punct";
    }
    if (ch === "}") {
      stream.next();
      if (top === "interp" || top === "dir") { close(top); state.stmt = false; state.kp = false; return "tpl"; }
      if (top === "block" || top === "obj") close(top); else if (state.over > 0) state.over--;
      state.stmt = false; state.kp = false;
      return "punct";
    }
    if (ch === "(") { stream.next(); open("paren"); state.stmt = false; state.kp = false; return "punct"; }
    if (ch === ")") { stream.next(); close("paren"); return "punct"; }
    if (ch === "[") { stream.next(); open("brack"); state.stmt = false; state.kp = false; return "punct"; }
    if (ch === "]") { stream.next(); close("brack"); return "punct"; }
    if (ch === ",") { stream.next(); if (top === "obj") state.kp = true; return "punct"; }
    if (stream.match("...") || stream.match(/^(?:=>|==|!=|<=|>=|&&|\|\|)/)) { state.kp = false; return "op"; }
    if (ch === ".") { stream.next(); return "punct"; }

    const start = stream.pos;
    const word = stream.match(IDENT);
    if (word) {
      const name = word[0];
      const rest = stream.string.slice(stream.pos);
      const after = stream.string[start - 1] === ".";   // x.name: an attribute of something, never a keyword or key
      const wasKey = state.kp, wasStmt = state.stmt;
      state.kp = false; state.stmt = false;
      if (after) return null;
      if (wasKey && (/^\s*=(?![=>])/.test(rest) || (top === "obj" && /^\s*:(?!:)/.test(rest)))) return "key";
      if (wasStmt) { state.label = true; return "keyword"; }
      if (state.label) return "label";
      if (name === "true" || name === "false") return "bool";
      if (name === "null") return "nul";
      if (CONTROL.has(name) || (top === "dir" && DIRECTIVE_WORDS.has(name))) return "ctl";
      if (NAMESPACES.has(name) && /^\.[A-Za-z_]/.test(rest)) return "ns";
      if (TYPES.has(name)) return "type";
      if (rest[0] === "(") return "func";
      return null;
    }
    state.kp = false; state.stmt = false;
    stream.next();
    return /[-+*/%<>=!?:~]/.test(ch) ? "op" : null;
  },
  languageData: { commentTokens: { line: "#", block: { open: "/*", close: "*/" } } },
  tokenTable,
};

export const hclLanguage = StreamLanguage.define({ name: "hcl", ...hclMode });

export function hcl() { return new LanguageSupport(hclLanguage); }
