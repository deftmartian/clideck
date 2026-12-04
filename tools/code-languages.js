// The code view's language table: @codemirror/language-data with three adjustments.
//  - Markdown loads with GFM (tables, strikethrough, task lists) and highlighted fenced code.
//  - Diff (language-data calls it "diff") the legacy mode emits a token named "error" that is not a highlight tag, which logs an "Unknown
//    highlighting tag" console warning; mapping it to `invalid` silences that.
//  - Go: qualified calls (fmt.Errorf) read as calls and method declarations as definitions.
//  - JS/TS/JSX/TSX: class method names read as function definitions.
// The tag patches are checked against the real parsers in test/fork/code-languages.test.js.
import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { languages as stock } from "@codemirror/language-data";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { styleTags, tags as t } from "@lezer/highlight";

export const GO_TAGS = {
  "CallExpr/SelectorExpr/FieldName": t.function(t.propertyName),
  "MethodDecl/FieldName": t.function(t.definition(t.variableName)),
};
export const JS_TAGS = { "MethodDeclaration/PropertyDefinition": t.function(t.definition(t.propertyName)) };
const PATCHES = { Go: GO_TAGS, JavaScript: JS_TAGS, TypeScript: JS_TAGS, JSX: JS_TAGS, TSX: JS_TAGS };

export function patched(support, tags) {
  return new LanguageSupport(support.language.configure({ props: [styleTags(tags)] }), support.support);
}

export const languages = stock.map((description) => {
  const { name } = description;
  const load = name === "Markdown" ? async () => markdown({ base: markdownLanguage, codeLanguages: languages })
    : name === "diff" ? async () => new LanguageSupport(StreamLanguage.define({ ...diff, tokenTable: { error: t.invalid } }))
    : PATCHES[name] ? async () => patched(await description.load(), PATCHES[name])
    : null;
  return load ? LanguageDescription.of({ name, alias: description.alias, extensions: description.extensions, filename: description.filename, load }) : description;
});
