// YAML plain scalars are all one node type (`Literal`), so `true`, `null` and `42` look like any other string.
// This finds the ones that YAML itself would read as booleans, null or numbers, so the view can colour them as
// constants. Keys are left alone. `scalarRanges` is plain (testable in Node); `yamlConstants` is the view plugin,
// limited to the visible ranges.
//
// Under Jinja (`site.yml.j2`) the YAML tree is not part of the main tree: @codemirror/lang-jinja mounts it as an
// overlay over the template's Text ranges, and Lezer's iteration never enters overlays (only resolveInner does).
// So each node that carries an overlay mount (NodeProp.mounted) is searched too, at its own offset: the overlay
// tree's positions count from the start of its first range.
import { syntaxTree } from "@codemirror/language";
import { Decoration, ViewPlugin } from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";
import { NodeProp } from "@lezer/common";

const CONSTANT = /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i;
const MAX_OVERLAY_DEPTH = 4;

// [from, to] document ranges of YAML plain scalars that read as constants, sorted by position.
export function scalarRanges(tree, slice, from, to) {
  const ranges = [];
  collect(tree, slice, from, to, 0, 0, ranges);
  return ranges.sort((a, b) => a[0] - b[0]);
}

function collect(tree, slice, from, to, offset, depth, ranges) {
  // An overlay that starts after the window holds nothing visible; clamping `to - offset` up to 0 would instead
  // search its first position.
  if (to < offset) return;
  tree.iterate({
    from: Math.max(0, from - offset), to: Math.max(0, to - offset),
    enter(node) {
      const mounted = depth < MAX_OVERLAY_DEPTH && node.tree ? node.tree.prop(NodeProp.mounted) : null;
      if (mounted && mounted.overlay && mounted.overlay.length) collect(mounted.tree, slice, from, to, offset + node.from + mounted.overlay[0].from, depth + 1, ranges);
      if (node.name !== "Literal") return undefined;
      const parent = node.node.parent;
      if (parent && parent.name === "Key") return false;
      const a = node.from + offset, b = node.to + offset;
      if (CONSTANT.test(slice(a, b).trim())) ranges.push([a, b]);
      return false;
    },
  });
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
