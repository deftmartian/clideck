// A small shell (sh/bash/zsh) tokenizer replacing @codemirror/legacy-modes' shell, which only knows a fixed list
// of command names (so `echo` was coloured and `tar`, `docker` and `$(date)` were not) and swallows whole `$(...)`
// substitutions as one string. This one colours the first word of every simple command, wherever it is: after a
// pipe, `&&`, `||`, `;`, `$(`, backtick, `then`, `do`, `{`, a case pattern, or a leading VAR=value.
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

export const tokenTable = {
  command: t.function(t.variableName),
  fndef: t.function(t.definition(t.variableName)),
  kw: t.controlKeyword,
  var: t.definition(t.variableName),   // $VAR and VAR=: the palette's "declared names" colour, as before
  quoted: t.string,
  note: t.comment,
  shebang: t.meta,
  flag: t.attributeName,
  numeric: t.number,
  punct: t.punctuation,
  operator: t.operator,
};

// Keywords that start a new command after them.
const OPENERS = new Set(["if", "then", "else", "elif", "while", "until", "do", "time", "!"]);
const CLOSERS = new Set(["fi", "done", "esac"]);

// The tokenizer itself, shared with the Dockerfile mode (shell-form RUN / CMD / ENTRYPOINT bodies).
export const shellMode = {
  startState: () => ({ stack: [], expect: true, cont: false, wait: null, fn: false, heredoc: null, pending: null, assign: false, depth: 0, pat: false, caseIn: false }),
  copyState: (s) => ({ ...s, stack: s.stack.slice() }),
  token(stream, state) {
    const top = state.stack[state.stack.length - 1];
    if (stream.sol()) {
      if (state.pending) { state.heredoc = state.pending; state.pending = null; }
      if (state.heredoc) {
        const h = state.heredoc;
        const line = h.strip ? stream.string.replace(/^\t+/, "") : stream.string;
        if (line === h.tag) state.heredoc = null;
        stream.skipToEnd();
        return "quoted";
      }
      if (!state.cont && (!top || top === "cmd" || top === "bq")) { state.expect = true; state.wait = null; }
      state.cont = false;
    }
    if (top === "sq") {
      if (!stream.skipTo("'")) { stream.skipToEnd(); return "quoted"; }
      stream.next(); state.stack.pop(); return "quoted";
    }
    if (top === "dq") {
      if (stream.eat('"')) { state.stack.pop(); return "quoted"; }
      if (stream.match("$(")) { state.stack.push("cmd"); state.expect = true; return "punct"; }
      if (stream.match(/^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9?@*#!$-])/)) return "var";
      if (stream.match(/^\\[\s\S]?/)) return "quoted";
      if (stream.match(/^[^"$\\]+/) || stream.next()) return "quoted";
    }
    if (stream.eatSpace()) return null;
    const ch = stream.peek();
    if (ch === "#") {
      const shebang = stream.pos === 0 && stream.string.startsWith("#!");
      stream.skipToEnd();
      return shebang ? "shebang" : "note";
    }
    if (ch === "'") { stream.next(); state.stack.push("sq"); return "quoted"; }
    if (ch === '"') { stream.next(); state.stack.push("dq"); return "quoted"; }
    if (ch === "`") {
      stream.next();
      if (top === "bq") state.stack.pop(); else state.stack.push("bq");
      state.expect = true; return "punct";
    }
    if (stream.match("$((") ) { state.stack.push("cmd"); state.stack.push("cmd"); state.expect = false; return "punct"; }
    if (stream.match("$(")) { state.stack.push("cmd"); state.expect = true; return "punct"; }
    if (stream.match(/^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9?@*#!$-])/)) { if (!state.assign) state.expect = false; state.assign = false; return "var"; }
    if (stream.match(/^\\$/)) { state.cont = true; return "punct"; }
    if (stream.match(/^\\./)) { state.expect = false; return null; }
    const heredoc = stream.match(/^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_]\w*))/);
    if (heredoc) { state.pending = { tag: heredoc[2] || heredoc[3] || heredoc[4], strip: heredoc[1] === "-" }; return "operator"; }
    if (stream.match(/^(?:\|\||&&|\|&|;;&?|;&|[|&;])/)) {
      state.expect = true; state.wait = null;
      if (state.depth > 0 && /^;[;&]/.test(stream.current())) state.pat = true;
      return "operator";
    }
    if (stream.match(/^(?:[0-9]?(?:<<<|>>|>&|<&|>\||<>|[<>]))/)) return "operator";
    if (stream.eat("(")) { state.stack.push("cmd"); return "punct"; }
    if (stream.eat(")")) {
      if (top === "cmd") { state.stack.pop(); state.expect = false; } else { state.expect = true; state.pat = false; }   // else: a case pattern ends
      return "punct";
    }
    if (stream.eat("{")) { state.expect = true; return "punct"; }
    if (stream.eat("}")) { state.expect = false; return "punct"; }
    if (stream.match(/^(?:\[\[?|\]\]?)/)) { state.expect = false; return "punct"; }
    if (stream.eat("=")) return "operator";
    if (!state.expect || state.wait) {
      if (stream.match(/^--?[A-Za-z0-9][\w-]*/)) return "flag";
    }
    if (stream.match(/^\d+(?![\w./-])/)) { if (!state.assign) state.expect = false; state.assign = false; return "numeric"; }
    if (stream.match(/^[A-Za-z_]\w*(?=\+?=)/)) { state.assign = true; return "var"; }   // assignment; leaves `expect` as it was (VAR=x cmd)
    const word = stream.match(/^[^\s|&;()<>$"'`\\=#{}[\]]+/);
    if (!word) { stream.next(); return null; }
    const text = word[0];
    if (state.assign) { state.assign = false; return null; }   // the value of VAR=value: `expect` is untouched
    if (state.pat && text !== "esac") return null;                                  // a case pattern
    if (state.fn) { state.fn = false; state.expect = false; return "fndef"; }
    if (state.wait === "forvar") { state.wait = "in"; state.caseIn = false; return "var"; }
    if (state.wait === "in") { if (text === "in") { if (state.depth > 0 && state.wait === "in" && state.caseIn) state.pat = true; state.wait = null; state.expect = false; return "kw"; } }
    if (state.expect) {
      if (text === "function") { state.fn = true; return "kw"; }
      if (OPENERS.has(text)) return "kw";
      if (text === "for" || text === "select") { state.wait = "forvar"; state.expect = false; return "kw"; }
      if (text === "case") { state.wait = "in"; state.caseIn = true; state.depth++; state.expect = false; return "kw"; }
      if (text === "esac") { state.depth = Math.max(0, state.depth - 1); state.pat = false; }
      if (CLOSERS.has(text)) { state.expect = false; return "kw"; }
      state.expect = false;
      if (stream.match(/^\s*\(\s*\)/, false)) return "fndef";
      return "command";
    }
    return null;
  },
};

export const shellLanguage = StreamLanguage.define({
  name: "shell",
  ...shellMode,
  languageData: { commentTokens: { line: "#" }, closeBrackets: { brackets: ["(", "[", "{", "'", '"', "`"] } },
  tokenTable,
});

export function shell() { return new LanguageSupport(shellLanguage); }
