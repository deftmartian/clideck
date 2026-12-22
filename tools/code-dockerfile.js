// A small Dockerfile tokenizer, replacing @codemirror/legacy-modes' dockerFile, which leaves arguments, flags and
// ENV pairs plain. Token names are mapped to Lezer tags by `tokenTable` so the code palette colours them.
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { shellMode, tokenTable as shellTable } from "./code-shell.js";

const INSTRUCTIONS = /^(?:FROM|RUN|CMD|LABEL|MAINTAINER|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL)\b/i;
const KEYED = /^(?:ENV|ARG|LABEL)$/i;

export const tokenTable = {
  ...shellTable,   // flag, numeric, quoted, note, punct and operator come from the shell table
  instruction: t.keyword,
  stage: t.definition(t.variableName),
  envvar: t.special(t.variableName),
  key: t.definition(t.propertyName),
  image: t.typeName,
  directive: t.meta,
};

// An instruction word was just read: set up what follows it.
function instruction(state, word) {
  state.instr = word.toUpperCase();
  state.keys = 0;
  state.afterOnbuild = state.instr === "ONBUILD";
  state.bodyPending = /^(?:RUN|CMD|ENTRYPOINT)$/.test(state.instr);   // shell-form bodies are tokenized as shell
  return "instruction";
}

export const dockerLanguage = StreamLanguage.define({
  name: "dockerfile",
  startState: () => ({ instr: null, cont: false, afterAs: false, afterOnbuild: false, flag: false, keys: 0, bodyPending: false, sh: null }),
  copyState: (s) => ({ ...s, sh: s.sh ? shellMode.copyState(s.sh) : null }),
  token(stream, state) {
    if (stream.sol()) {
      state.flag = false;   // a flag value never reaches across lines
      // A BuildKit heredoc (RUN <<EOF ... EOF) runs on past the line end: its body belongs to the shell tokenizer.
      if (state.sh && (state.sh.heredoc || state.sh.pending)) return shellMode.token(stream, state.sh);
      const continued = state.cont;
      if (!continued) { state.instr = null; state.sh = null; state.bodyPending = false; state.afterOnbuild = false; }
      state.cont = false;
      stream.eatSpace();
      if (stream.peek() === "#") {
        const directive = /^#\s*[a-z]+\s*=/i.test(stream.string);
        stream.skipToEnd();
        state.cont = continued;   // Docker drops comment lines inside a continued instruction
        return directive ? "directive" : "note";
      }
      if (!state.instr && stream.match(INSTRUCTIONS)) return instruction(state, stream.current().trim());
    }
    if (stream.eatSpace()) { if (stream.eol() && /\\\s*$/.test(stream.string)) state.cont = true; return null; }
    if (stream.eol()) return null;
    if (state.afterOnbuild) {   // ONBUILD RUN make: the word after ONBUILD is an instruction in its own right
      state.afterOnbuild = false;
      if (stream.match(INSTRUCTIONS)) return instruction(state, stream.current());
    }
    const instr = state.instr;
    if (state.bodyPending && !state.flag && !stream.match(/^(?:--|\\\s*$)/, false)) {
      state.bodyPending = false;
      if (stream.peek() !== "[") state.sh = shellMode.startState();   // exec form ([...]) stays as it is
    }
    if (state.sh) {
      const style = shellMode.token(stream, state.sh);
      if (stream.eol() && /\\\s*$/.test(stream.string)) state.cont = true;
      return style;
    }
    const fromValue = instr === "COPY" && /--from=$/.test(stream.string.slice(0, stream.pos));   // COPY --from=<stage>
    // Quoted strings, with backslash escapes.
    const q = stream.peek();
    if (q === '"' || q === "'") {
      stream.next();
      for (let c, esc = false; (c = stream.next()) != null; esc = !esc && c === "\\" && q === '"') if (c === q && !esc) break;
      return "quoted";
    }
    if (stream.match(/^\$(?:\{[^}\s]*\}|[A-Za-z_][A-Za-z0-9_]*)/)) { state.flag = false; return "envvar"; }   // --platform=$VAR: the value is done
    if (stream.match(/^\\\s*$/)) { state.cont = true; return "punct"; }
    if (stream.match(/^[[\],]/)) return "punct";
    if (instr === "HEALTHCHECK" && stream.match(/^(?:CMD|NONE)\b/i)) { state.bodyPending = /^cmd$/i.test(stream.current()); return "instruction"; }   // HEALTHCHECK [options] CMD ...
    if (stream.match(/^--[A-Za-z][\w-]*/)) { state.flag = stream.peek() === "="; return "flag"; }
    if (state.flag) {   // `=value` after a flag: the value stays plain (--platform=linux/amd64, --chown=1000:1000)
      if (stream.match(/^=/)) return "operator";
      state.flag = false;
      if (!fromValue) { stream.match(/^[^\s$]+/); return null; }
    }
    if (instr === "FROM") {
      if (state.afterAs) { state.afterAs = false; stream.match(/^[\w.-]+/); return "stage"; }
      if (stream.match(/^as\b/i)) { state.afterAs = true; return "instruction"; }
      if (stream.match(/^[^\s$]+/)) return "image";
    }
    if (KEYED.test(instr || "") && stream.match(state.keys === 0 ? /^[A-Za-z_][\w.-]*/ : /^[A-Za-z_][\w.-]*(?==)/)) { state.keys++; return "key"; }   // ARG NAME, ENV NAME value, NAME=value
    if (fromValue && stream.match(/^[\w.-]+/)) return "stage";
    if (stream.match(/^=/)) return "operator";
    if (stream.match(/^\d+(?:-\d+)?(?:\/(?:tcp|udp))?(?![\w.-])/)) return "numeric";
    stream.match(/^[^\s"'$\\[\],=]+/) || stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "#" } },
  tokenTable,
});

export function dockerfile() { return new LanguageSupport(dockerLanguage); }
