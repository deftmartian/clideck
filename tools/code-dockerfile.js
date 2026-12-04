// A small Dockerfile tokenizer, replacing @codemirror/legacy-modes' dockerFile, which leaves arguments, flags and
// ENV pairs plain. Token names are mapped to Lezer tags by `tokenTable` so the code palette colours them.
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { shellMode, tokenTable as shellTable } from "./code-shell.js";

const INSTRUCTIONS = /^(?:FROM|RUN|CMD|LABEL|MAINTAINER|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL)\b/i;
const KEYED = /^(?:ENV|ARG|LABEL)$/i;

export const tokenTable = {
  ...shellTable,
  instruction: t.keyword,
  stage: t.definition(t.variableName),
  flag: t.attributeName,
  envvar: t.special(t.variableName),
  key: t.definition(t.propertyName),
  image: t.typeName,
  numeric: t.number,
  quoted: t.string,
  directive: t.meta,
  note: t.comment,
  punct: t.punctuation,
  operator: t.operator,
};

export const dockerLanguage = StreamLanguage.define({
  name: "dockerfile",
  startState: () => ({ instr: null, cont: false, arg: 0, afterAs: false, exec: false, flag: false, keys: 0, bodyPending: false, sh: null }),
  copyState: (s) => ({ ...s, sh: s.sh ? shellMode.copyState(s.sh) : null }),
  token(stream, state) {
    if (stream.sol()) {
      state.flag = false;   // a flag value never reaches across lines
      if (!state.cont) { state.instr = null; state.arg = 0; state.exec = false; state.sh = null; state.bodyPending = false; }
      state.cont = false;
      stream.eatSpace();
      if (stream.peek() === "#") {
        const directive = /^#\s*[a-z]+\s*=/i.test(stream.string);
        stream.skipToEnd();
        return directive ? "directive" : "note";
      }
      if (!state.instr && stream.match(INSTRUCTIONS)) {
        state.instr = stream.current().toUpperCase();
        state.keys = 0;
        state.bodyPending = /^(?:RUN|CMD|ENTRYPOINT)$/.test(state.instr);   // shell-form bodies are tokenized as shell
        return "instruction";
      }
    }
    if (stream.eatSpace()) { if (stream.eol() && /\\\s*$/.test(stream.string)) state.cont = true; return null; }
    if (stream.eol()) return null;
    const instr = state.instr;
    if (state.bodyPending && !state.flag && !stream.match(/^--/, false)) {
      state.bodyPending = false;
      if (stream.peek() !== "[") state.sh = shellMode.startState();   // exec form ([...]) stays as it is
    }
    if (state.sh) {
      const style = shellMode.token(stream, state.sh);
      if (stream.eol() && /\\\s*$/.test(stream.string)) state.cont = true;
      return style;
    }
    // Quoted strings, with backslash escapes.
    const q = stream.peek();
    if (q === '"' || q === "'") {
      stream.next();
      for (let c, esc = false; (c = stream.next()) != null; esc = !esc && c === "\\" && q === '"') if (c === q && !esc) break;
      return "quoted";
    }
    if (stream.match(/^\$(?:\{[^}\s]*\}|[A-Za-z_][A-Za-z0-9_]*)/)) return "envvar";
    if (stream.match(/^\\\s*$/)) { state.cont = true; return "punct"; }
    if (stream.match(/^[[\],]/)) { if (stream.current() === "[") state.exec = true; return "punct"; }
    if (instr === "HEALTHCHECK" && stream.match(/^(?:CMD|NONE)\b/i)) { state.bodyPending = /^cmd$/i.test(stream.current()); return "instruction"; }   // HEALTHCHECK [options] CMD ...
    if (stream.match(/^--[A-Za-z][\w-]*/)) { state.flag = stream.peek() === "="; return "flag"; }
    if (stream.match(/^-[A-Za-z0-9][\w-]*/)) return "flag";   // short flags in RUN lines: -f, -qO-
    if (state.flag) {   // `=value` after a flag: the value stays plain (--platform=linux/amd64, --chown=1000:1000)
      if (stream.match(/^=/)) return "operator";
      state.flag = false;
      if (instr !== "COPY" || !/--from=$/.test(stream.string.slice(0, stream.pos))) { stream.match(/^[^\s$]+/); return null; }
    }
    if (instr === "FROM") {
      if (state.afterAs) { state.afterAs = false; stream.match(/^[\w.-]+/); return "stage"; }
      if (stream.match(/^as\b/i)) { state.afterAs = true; return "instruction"; }
      if (stream.match(/^[^\s$]+/)) return "image";
    }
    if (KEYED.test(instr || "") && !state.exec && stream.match(state.keys === 0 ? /^[A-Za-z_][\w.-]*/ : /^[A-Za-z_][\w.-]*(?==)/)) { state.keys++; return "key"; }   // ARG NAME, ENV NAME value, NAME=value
    if (instr === "COPY" && /^--from=$/.test(stream.string.slice(Math.max(0, stream.pos - 7), stream.pos)) && stream.match(/^[\w.-]+/)) return "stage";
    if (stream.match(/^=/)) return "operator";
    if (stream.match(/^\d+(?:-\d+)?(?:\/(?:tcp|udp))?(?![\w.-])/)) return "numeric";
    stream.match(/^[^\s"'$\\[\],=]+/) || stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "#" } },
  tokenTable,
});

export function dockerfile() { return new LanguageSupport(dockerLanguage); }
