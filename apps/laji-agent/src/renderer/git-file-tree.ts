// Directory tree over changed-file paths, IDEA-style: every sibling folder gets its
// own row, and a chain of folders with a single folder child collapses into one label
// ("src/main/java/recloud/one/service/api") so the tree stays shallow.

export interface FileTreeNode {
  /** Display label — one segment at the top level, a flattened chain below. */
  label: string;
  /** Full slash path: directory prefix for folders, file path for leaves. */
  path: string;
  dir: boolean;
  children: FileTreeNode[];
}

interface RawNode {
  label: string;
  path: string;
  dir: boolean;
  children: RawNode[];
}

export function buildFileTree(paths: string[], collapseTopChains = false): FileTreeNode[] {
  const root: RawNode = { label: "", path: "", dir: true, children: [] };
  for (const path of paths) {
    const parts = path.split("/");
    let level = root;
    let prefix = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      prefix = prefix === "" ? part : `${prefix}/${part}`;
      const leaf = i === parts.length - 1;
      let node = level.children.find((n) => n.label === part && n.dir !== leaf);
      if (node === undefined) {
        node = { label: part, path: prefix, dir: !leaf, children: [] };
        level.children.push(node);
      }
      level = node;
    }
  }
  // Below the top level, collapse folder chains that carry a single folder child.
  const flatten = (node: RawNode): FileTreeNode => {
    let label = node.label;
    let cur = node;
    while (cur.dir && cur.children.length === 1) {
      const only = cur.children[0];
      if (only === undefined || !only.dir) break;
      label = `${label}/${only.label}`;
      cur = only;
    }
    return { label, path: cur.path, dir: cur.dir, children: cur.children.map(flatten) };
  };
  // Top-level rows stay un-flattened (IDEA keeps the module as its own row) —
  // unless collapseTopChains: the caller already roots the tree at a content
  // root, so a lone `src` chain below it must collapse like IDEA.
  return root.children.map((top) => {
    const node = { label: top.label, path: top.path, dir: top.dir, children: top.children.map(flatten) };
    return collapseTopChains ? flatten(node) : node;
  });
}

/** All file paths under a node (the node itself when it is a file). */
export function filesUnder(node: FileTreeNode): string[] {
  if (!node.dir) return [node.path];
  return node.children.flatMap(filesUnder);
}
