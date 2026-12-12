// The code view's language table: @codemirror/language-data with these adjustments.
//  - Markdown loads with GFM (tables, strikethrough, task lists) and highlighted fenced code.
//  - Diff (language-data calls it "diff"): the legacy mode emits a token named "error" that is not a highlight tag,
//    which logs an "Unknown highlighting tag" console warning; mapping it to `invalid` silences that.
//  - Tag patches for Go, JS/TS/JSX/TSX, Python, Rust, CSS and YAML (calls, definitions, decorators, custom properties,
//    plain scalars), and SQL (common functions and window words), each listed below with its reason.
//  - Shell and Dockerfile use our own tokenizers (tools/code-shell.js, tools/code-dockerfile.js), not the legacy modes.
//  - Terraform / OpenTofu (tools/code-hcl.js) is ours too: language-data has no HCL. `*.tfstate` is JSON.
//  - `.cfg` and systemd / NetworkManager / yum unit extensions read as INI ("Properties files"); stock maps `.cfg` to
//    TTCN-CFG, which colours ansible.cfg as noise.
//  - resolveLanguage() adds the rules a bare file name cannot express: `X.j2` is Jinja over the language of `X`
//    (not over HTML), extensionless group_vars / host_vars files and files that begin `---` are YAML, and an Ansible
//    Vault file has no language.
// The patches are checked against the real parsers in test/fork/code-languages.test.js.
import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { languages as stock } from "@codemirror/language-data";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { sql, StandardSQL, PostgreSQL, MySQL, SQLDialect } from "@codemirror/lang-sql";
import { shell } from "./code-shell.js";
import { dockerfile } from "./code-dockerfile.js";
import { hcl } from "./code-hcl.js";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { styleTags, tags as t } from "@lezer/highlight";

export const GO_TAGS = {
  "CallExpr/SelectorExpr/FieldName": t.function(t.propertyName),
  "MethodDecl/FieldName": t.function(t.definition(t.variableName)),
  "Case/default": t.controlKeyword,
  'PointerType/"*"': t.operator,   // like the `*` in 2*time.Second
};
export const RS_TAGS = {
  "StructItem/TypeIdentifier": t.definition(t.typeName),
  "EnumItem/TypeIdentifier": t.definition(t.typeName),
  "TraitItem/TypeIdentifier": t.definition(t.typeName),
  "TypeItem/TypeIdentifier": t.definition(t.typeName),
  "CallExpression/ScopedIdentifier/Identifier": t.function(t.variableName),
  // The leaf of a `use` path reads like the same name elsewhere (`HashMap::new`, `HashMap<K, V>`): orchid, not sky.
  "UseDeclaration/BoundIdentifier": t.namespace,
  "UseDeclaration/ScopedIdentifier/BoundIdentifier": t.namespace,
  "UseList/BoundIdentifier": t.namespace,
  "UseList/ScopedIdentifier/BoundIdentifier": t.namespace,
};
export const CSS_TAGS = {
  // Custom properties: `--accent: red` and `var(--accent)` read like any other property name.
  "Declaration/VariableName": t.propertyName,
  "ArgList/VariableName": t.propertyName,
  "CallExpression/Callee": t.function(t.variableName),
  "CallLiteral/CallTag": t.function(t.variableName),
};
export const JS_TAGS = {
  "MethodDeclaration/PropertyDefinition": t.function(t.definition(t.propertyName)),
  "CallExpression/InstantiationExpression/VariableName": t.function(t.variableName),
  "NewExpression/VariableName": t.className,
  "NewExpression/InstantiationExpression/VariableName": t.className,
};
export const PY_TAGS = {
  "Decorator/VariableName": t.macroName,
  "Decorator/MemberExpression/PropertyName": t.macroName,
  // Not "TypeDef/...": that would also colour the `:` and `->` tokens, which have no node of their own.
  "TypeDef/VariableName": t.typeName,
  "TypeDef/MemberExpression/...": t.typeName,
  "TypeDef/BinaryExpression/...": t.typeName,
};
// Plain scalars read as strings, like quoted ones; keys keep the property colour. (true / null / numbers are
// recoloured as constants by the view plugin in tools/code-yaml.js: the grammar does not tell them apart.)
export const YAML_TAGS = { "Literal": t.string, "Key/Literal": t.definition(t.propertyName) };
// SQL: common functions are "builtin" words, which the stock tag table leaves as plain names; render them as calls.
export const SQL_BUILTINS = "sum round now avg min max coalesce count upper lower length substring cast date_trunc extract string_agg array_agg row_number rank dense_rank lag lead nullif concat trim replace abs ceil floor greatest least";
const SQL_TAGS = { Builtin: t.function(t.variableName) };
// Window and frame clauses are plain identifiers in the stock word table.
export const SQL_KEYWORDS = "over partition window rows range between unbounded preceding following current row filter within";
// The stock dialects keep their word table in `dialect.words` (token ids); a dialect with `keywords` rebuilds it
// from `keywords` + `builtin`, one without keeps `words`. Setting both covers either. MySQL's "charset" is a
// known builtin word, which gives us the Builtin token id without hard-coding it.
const BUILTIN_ID = MySQL.dialect.words.charset;
const KEYWORD_ID = StandardSQL.dialect.words.select;
const withBuiltins = (base) => {
  const words = { ...base.dialect.words };
  for (const fn of SQL_BUILTINS.split(" ")) words[fn] = BUILTIN_ID;
  for (const kw of SQL_KEYWORDS.split(" ")) words[kw] = KEYWORD_ID;
  return SQLDialect.define({ ...base.spec, words, builtin: ((base.spec.builtin || "") + " " + SQL_BUILTINS).trim(), keywords: undefined === base.spec.keywords ? undefined : base.spec.keywords + " " + SQL_KEYWORDS });
};
const sqlSupport = (base) => { const support = sql({ dialect: withBuiltins(base) }); return patched(support, SQL_TAGS); };
const PATCHES = { YAML: YAML_TAGS, Python: PY_TAGS, Rust: RS_TAGS, CSS: CSS_TAGS, Go: GO_TAGS, JavaScript: JS_TAGS, TypeScript: JS_TAGS, JSX: JS_TAGS, TSX: JS_TAGS };

export function patched(support, tags) {
  return new LanguageSupport(support.language.configure({ props: [styleTags(tags)] }), support.support);
}

// Unit-style files that are INI in all but name (the legacy Properties mode reads `[Section]` headers and `key=value`).
export const INI_EXTENSIONS = ["cfg", "service", "timer", "socket", "mount", "target", "path", "nmconnection", "link", "network", "netdev", "repo"];
const TFSTATE = /\.tfstate(?:\.backup)?$/;

export const languages = [...stock.map((description) => {
  const { name } = description;
  if (name === "TTCN_CFG") return LanguageDescription.of({ name, alias: description.alias, extensions: description.extensions.filter((e) => e !== "cfg"), filename: description.filename, load: () => description.load() });
  if (name === "Properties files") return LanguageDescription.of({ name, alias: description.alias, extensions: [...description.extensions, ...INI_EXTENSIONS], filename: description.filename, load: () => description.load() });
  if (name === "JSON") return LanguageDescription.of({ name, alias: description.alias, extensions: description.extensions, filename: TFSTATE, load: () => description.load() });
  const load = name === "Markdown" ? async () => markdown({ base: markdownLanguage, codeLanguages: languages })
    : name === "SQL" ? async () => sqlSupport(StandardSQL)
    : name === "PostgreSQL" ? async () => sqlSupport(PostgreSQL)
    : name === "Shell" ? async () => shell()
    : name === "Dockerfile" ? async () => dockerfile()
    : name === "diff" ? async () => new LanguageSupport(StreamLanguage.define({ ...diff, tokenTable: { error: t.invalid } }))
    : PATCHES[name] ? async () => patched(await description.load(), PATCHES[name])
    : null;
  return load ? LanguageDescription.of({ name, alias: description.alias, extensions: description.extensions, filename: description.filename, load }) : description;
}), LanguageDescription.of({ name: "Terraform", alias: ["hcl", "tf", "terraform", "tofu"], extensions: ["tf", "tfvars", "hcl", "tofu"], load: async () => hcl() })];

// ── names and paths that need more than an extension ──
const JINJA_SUFFIX = /\.(?:j2|jinja2?)$/i;
const VAULT_HEAD = /^\$ANSIBLE_VAULT;/;
const YAML_HEAD = /^---[ \t]*(?:\r?\n|$)/;
const ANSIBLE_VARS = /(?:^|[\\/])(?:group_vars|host_vars)[\\/]/;
const baseName = (path) => String(path || "").split(/[\\/]/).pop();
const byName = (name) => languages.find((language) => language.name === name);

// A language that shows nothing: the template text under Jinja when the real file type is unknown (not HTML).
const inertBase = () => new LanguageSupport(StreamLanguage.define({ name: "text", token(stream) { stream.skipToEnd(); return null; } }));
const jinjaCache = new Map();
function jinjaOver(inner) {
  const key = inner ? inner.name : "";
  if (!jinjaCache.has(key)) {
    jinjaCache.set(key, LanguageDescription.of({
      name: inner ? "Jinja (" + inner.name + ")" : "Jinja",
      load: async () => {
        const { jinja } = await import("@codemirror/lang-jinja");
        return jinja({ base: inner ? await inner.load() : inertBase() });
      },
    }));
  }
  return jinjaCache.get(key);
}

// Whether the view should add the YAML scalar colouring (tools/code-yaml.js) for this language.
export const usesYaml = (description) => !!description && (description.name === "YAML" || description.name === "Jinja (YAML)");

function resolveBase(file, path, text) {
  const found = LanguageDescription.matchFilename(languages, file);
  if (found) return found;
  // Ansible variable files have no extension: `group_vars/all`, `host_vars/web1`. A leading `---` says YAML anywhere.
  if (file && !/.\./.test(file) && (ANSIBLE_VARS.test(path) || YAML_HEAD.test(text))) return byName("YAML");
  return null;
}

// The language for a file: `name` is the file name, `hints.path` the full path when the host knows one, and
// `hints.text` the content (only its first line matters). Cheap and synchronous, like matchFilename: nothing loads
// until description.load() is called. Returns a LanguageDescription or null.
export function resolveLanguage(name, hints = {}) {
  const path = String(hints.path || name || "");
  const text = typeof hints.text === "string" ? hints.text : "";
  const file = baseName(name || path);
  if (VAULT_HEAD.test(text)) return null;   // an encrypted Ansible Vault file is not YAML
  const suffix = JINJA_SUFFIX.exec(file);
  if (suffix) return jinjaOver(resolveBase(file.slice(0, suffix.index), JINJA_SUFFIX.test(path) ? path.replace(JINJA_SUFFIX, "") : path, text));
  return resolveBase(file, path, text);
}
