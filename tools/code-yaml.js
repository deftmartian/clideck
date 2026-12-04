// YAML plain scalars are all one node type (`Literal`), so `true`, `null` and `42` look like any other string.
// This finds the ones that YAML itself would read as booleans, null or numbers, so the view can colour them as
// constants. Keys are left alone. `scalarRanges` is plain (testable in Node); `yamlConstants` is the view plugin,
// limited to the visible ranges.
import { syntaxTree } from "@codemirror/language";
import { Decoration, ViewPlugin } from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";

const CONSTANT = /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i;

export function scalarRanges(tree, slice, from, to) {
  const ranges = [];
  tree.iterate({
    from, to,
    enter(node) {
      if (node.name !== "Literal") return;
      const parent = node.node.parent;
      if (parent && parent.name === "Key") return false;
      if (CONSTANT.test(slice(node.from, node.to).trim())) ranges.push([node.from, node.to]);
      return false;
    },
  });
  return ranges;
}

const mark = Decoration.mark({ class: "cm-yamlConstant" });

export const yamlConstants = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) this.decorations = this.build(update.view);
  }
  build(view) {
    const builder = new RangeSetBuilder();
    const tree = syntaxTree(view.state);
    const seen = new Set();
    for (const { from, to } of view.visibleRanges) {
      for (const [a, b] of scalarRanges(tree, (x, y) => view.state.sliceDoc(x, y), from, to)) {
        if (seen.has(a)) continue;
        seen.add(a); builder.add(a, b, mark);
      }
    }
    return builder.finish();
  }
}, { decorations: (plugin) => plugin.decorations });
