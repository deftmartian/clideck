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

const MAX_DEPTH = 64;

// Keywords that start a new command after them.
const OPENERS = new Set(["if", "then", "else", "elif", "while", "until", "do", "time", "!"]);
const CLOSERS = new Set(["fi", "done", "esac"]);

// The tokenizer itself, shared with the Dockerfile mode (shell-form RUN / CMD / ENTRYPOINT bodies).
export const shellMode = {
  startState: () => ({ stack: [], expect: true, cont: false, wait: null, fn: false, heredoc: null, pending: null, assign: false, depth: 0, pat: false, caseIn: false, saved: [] }),
  copyState: (s) => ({ ...s, stack: s.stack.slice(), saved: s.saved.slice() }),
  token(stream, state) {
    const top = state.stack[state.stack.length - 1];
    // Frames that nest commands or expressions (cmd, bq, arr, arith, arithp) remember the `assign`/`expect` they were
    // opened with, so `X=$(date) make` and `arr=(a b) make` still see `make` as the command. Quotes keep no memory.
    // The nesting is capped: a file of unclosed `(` must not grow the state (copied per line) without limit.
    const open = (frame) => { if (state.stack.length >= MAX_DEPTH) { state.assign = false; return; } state.stack.push(frame); state.saved.push({ assign: state.assign, expect: state.expect }); state.assign = false; };
    const close = () => { const s = state.saved.pop(); state.stack.pop(); state.assign = s.assign; state.expect = s.assign && s.expect; };
    const math = top === "arith" || top === "arithp";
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
      state.assign = false;
    }
    if (top === "sq") {
      if (!stream.skipTo("'")) { stream.skipToEnd(); return "quoted"; }
      stream.next(); state.stack.pop(); return "quoted";
    }
    if (top === "dq") {
      if (stream.eat('"')) { state.stack.pop(); return "quoted"; }
      if (stream.match("$((")) { open("arith"); state.expect = false; return "punct"; }
      if (stream.match("$(")) { open("cmd"); state.expect = true; return "punct"; }
      if (stream.match(/^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9?@*#!$-])/)) return "var";
      if (stream.match(/^\\[\s\S]?/)) return "quoted";
      if (stream.match(/^[^"$\\]+/) || stream.next()) return "quoted";
    }
    if (stream.eatSpace()) { state.assign = false; return null; }   // an assignment's value is one word
    const ch = stream.peek();
    // `#` starts a comment only where a word could start; inside a word (`page#frag`, `16#ff`) it is just a character.
    if (ch === "#" && stream.pos > 0 && !/[\s|&;()<>]/.test(stream.string[stream.pos - 1])) { stream.next(); return null; }
    if (ch === "#") {
      const shebang = stream.pos === 0 && stream.string.startsWith("#!");
      stream.skipToEnd();
      return shebang ? "shebang" : "note";
    }
    if (ch === "'") { stream.next(); state.stack.push("sq"); return "quoted"; }
    if (ch === '"') { stream.next(); state.stack.push("dq"); return "quoted"; }
    if (ch === "`") {
      stream.next();
      if (top === "bq") close(); else { open("bq"); state.expect = true; }
      return "punct";
    }
    if (stream.match("$((")) { open("arith"); state.expect = false; return "punct"; }
    if (stream.match("$(")) { open("cmd"); state.expect = true; return "punct"; }
    // `((expr))` as a command (or after `for`): arithmetic, so `<<` inside it is a shift, not a heredoc.
    if ((state.expect || state.wait === "forvar") && !math && stream.match(/^\(\((?=.{0,200}\)\))/)) { open("arith"); state.expect = false; return "punct"; }
    if (stream.match(/^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9?@*#!$-])/)) { if (!state.assign) state.expect = false; return "var"; }
    if (stream.match(/^\\$/)) { state.cont = true; return "punct"; }
    if (stream.match(/^\\./)) { if (!state.assign) state.expect = false; return null; }
    const heredoc = !math && stream.match(/^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([\w.:@%+,/-]+))/);
    // The tag may hold `-` or `.` (END-OF), or be backslash-quoted (<<\EOF).
    if (heredoc) { state.pending = { tag: heredoc[2] ?? heredoc[3] ?? heredoc[4], strip: heredoc[1] === "-" }; return "operator"; }
    // <(cmd) and >(cmd): process substitution runs a command list, like $( ).
    if (!math && stream.match(/^[<>]\(/)) { open("cmd"); state.expect = true; return "punct"; }
    if (stream.match(/^&>>?/)) { state.assign = false; return "operator"; }   // &> file: a redirect, not a separator
    if (stream.match(/^(?:\|\||&&|\|&|;;&?|;&|[|&;])/)) {
      state.assign = false; state.wait = null;
      if (!math) state.expect = true;
      if (state.depth > 0 && /^;[;&]/.test(stream.current())) state.pat = true;
      return "operator";
    }
    if (stream.match(/^(?:[0-9]?(?:<<<|>>|>&|<&|>\||<>|[<>]))/)) { state.assign = false; return "operator"; }
    if (stream.eat("(")) {
      const array = state.assign && stream.pos > 1 && stream.string[stream.pos - 2] === "=";   // arr=(a b c): words, not commands
      if (array) { open("arr"); state.expect = false; } else open(math ? "arithp" : "cmd");
      return "punct";
    }
    if (stream.eat(")")) {
      if (top === "arith") { close(); stream.eat(")"); }                    // the `))` of $(( ))
      else if (top === "cmd" || top === "arr" || top === "arithp") close();
      else { state.assign = false; state.expect = true; state.pat = false; }   // else: a case pattern ends
      return "punct";
    }
    if (stream.eat("{")) {
      // `{` opens a group only as a lone word; in `foo.{js,ts}` it is brace expansion.
      const lone = (stream.pos < 2 || /[\s;&|()]/.test(stream.string[stream.pos - 2])) && (stream.eol() || /\s/.test(stream.peek()));
      if (lone) state.expect = true;
      return "punct";
    }
    if (stream.eat("}")) { state.expect = false; return "punct"; }
    if (stream.match(/^(?:\[\[?|\]\]?)/)) { state.expect = false; return "punct"; }
    if (stream.match(/^\+?=/)) return "operator";
    if (!state.expect || state.wait) {
      if (stream.match(/^--?[A-Za-z0-9][\w-]*/)) return "flag";
    }
    if (stream.match(/^\d+(?![\w./-])/)) { if (!state.assign) state.expect = false; return "numeric"; }
    if (stream.match(/^[A-Za-z_]\w*(?:\[[^\]\s]{0,100}\])?(?=\+?=)/)) { state.assign = true; return "var"; }   // assignment; leaves `expect` as it was (VAR=x cmd)
    const word = stream.match(/^[^\s|&;()<>$"'`\\=#{}[\]]+/);
    if (!word) { stream.next(); return null; }
    const text = word[0];
    if (state.assign) return null;   // the value of VAR=value: `expect` is untouched
    if (state.pat && text !== "esac") return null;                                  // a case pattern
    if (state.fn) { state.fn = false; state.expect = false; return "fndef"; }
    if (state.wait === "forvar") { state.wait = "in"; state.caseIn = false; return "var"; }
    if (state.wait === "in") { if (text === "in") { if (state.depth > 0 && state.caseIn) state.pat = true; state.wait = null; state.expect = false; return "kw"; } }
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
