// Fork: the Changes view's folder tree (List / Tree in the file sidebar). Pure: files in, rows and one file order out.
//
// A node keeps its sub-folders and its files apart (`dirs` map, `files` list), never in one map by name: a diff can
// hold both `D foo` and `A foo/bar`, a file and a folder with the same name. Folders come before files, each level
// sorted by name (code-unit order, as the server sorts paths). A folder with no files of its own and exactly one
// sub-folder is drawn as one row (`src/fork`), keyed by its deepest real path, never by its label.
//
// The tree order of a subset of files is a subsequence of the tree order of all of them (whether one path sorts
// before another depends only on the two paths), so the sections (every file) and a filtered list agree on order.

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

export function buildTree(files) {
  const root = { name: "", path: "", dirs: new Map(), files: [], count: 0 };
  for (const meta of files) {
    const parts = meta.path.split("/");
    let node = root;
    node.count++;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { name: parts[i], path: node.path ? node.path + "/" + parts[i] : parts[i], dirs: new Map(), files: [], count: 0 };
        node.dirs.set(parts[i], child);
      }
      node = child;
      node.count++;
    }
    node.files.push(meta);
  }
  return root;
}

// -> { rows, order }
//   rows   what the list draws, in order: { kind: "dir", path, label, depth, count, open } | { kind: "file", meta, depth }
//          (nothing inside a closed folder)
//   order  every file in tree order, closed folders included: the order the sections and file navigation use
// `collapsed`: a Set of real folder paths. `expandAll` ignores it (a filter is typed: no match may be hidden).
export function layoutTree(files, { collapsed = new Set(), expandAll = false } = {}) {
  const rows = [], order = [];
  const walk = (node, depth, hidden) => {
    for (const dir of [...node.dirs.values()].sort((a, b) => byName(a.name, b.name))) {
      let end = dir, label = dir.name;
      while (!end.files.length && end.dirs.size === 1) { end = end.dirs.values().next().value; label += "/" + end.name; }
      const open = expandAll || !collapsed.has(end.path);
      if (!hidden) rows.push({ kind: "dir", path: end.path, label, depth, count: end.count, open });
      walk(end, depth + 1, hidden || !open);
    }
    for (const meta of [...node.files].sort((a, b) => byName(baseName(a.path), baseName(b.path)))) {
      order.push(meta);
      if (!hidden) rows.push({ kind: "file", meta, depth });
    }
  };
  walk(buildTree(files), 0, false);
  return { rows, order };
}

export const treeOrder = (files) => layoutTree(files, { expandAll: true }).order;
