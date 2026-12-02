// IDEA-style content-root grouping for changed-file trees: the push dialog and
// the Git log details both group files by the nearest build-marker dir
// (Maven/npm module root) instead of the git repo root.

import { buildFileTree, type FileTreeNode } from "./git-file-tree";

export const BUILD_MARKERS = ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "package.json"];

/** Dirs among `paths`' ancestors containing a build marker, deepest only —
 *  an aggregator pom (`src/server`) must not shadow the modules inside it. */
export async function detectContentRoots(paths: string[]): Promise<string[]> {
  const dirs = new Set<string>();
  for (const p of paths) {
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i += 1) dirs.add(segs.slice(0, i).join("/"));
  }
  const candidates: string[] = [];
  for (const d of dirs) for (const m of BUILD_MARKERS) candidates.push(`${d}/${m}`);
  const found = (await window.nerve.invoke("files:existingPaths", { paths: candidates })) ?? [];
  const markerDirs = new Set(found.map((p) => p.slice(0, p.lastIndexOf("/"))));
  return [...markerDirs]
    .filter((d) => ![...markerDirs].some((o) => o !== d && o.startsWith(`${d}/`)))
    .sort((a, b) => a.localeCompare(b));
}

export interface RootGroup {
  key: string;
  /** Module dir basename, or the workspace name for the leftover repo-root group. */
  name: string;
  /** Repo-relative path shown as the gray hint; "" for the repo-root group. */
  hint: string;
  root: string;
  files: string[];
}

/** Group changed files by their nearest content root; files outside any root
 *  (e.g. .gitignore, .laji) fall under the workspace-root group. */
export function groupFilesByRoots(files: string[], roots: string[], fallbackName: string): RootGroup[] {
  const groups = new Map<string, RootGroup>();
  for (const f of files) {
    const r = roots.find((x) => f === x || f.startsWith(`${x}/`));
    const key = r ?? "__repo__";
    let g = groups.get(key);
    if (g === undefined) {
      // Name shows only the module basename ("recloud-one-sdk"); the full
      // repo-relative path goes to the grey hint — never the same text twice.
      const name = r === undefined ? fallbackName : r.slice(r.lastIndexOf("/") + 1);
      g = { key, name, hint: r ?? "", root: r ?? "", files: [] };
      groups.set(key, g);
    }
    g.files.push(f);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.root === "") return 1;
    if (b.root === "") return -1;
    return a.name.localeCompare(b.name);
  });
}

/** Rewrite relative tree paths back to full repo paths so status lookup, diff
 *  clicks and collapse keys all work on the full path. */
export function remapTreePaths(nodes: FileTreeNode[], prefix: string): FileTreeNode[] {
  return nodes.map((n) => ({
    ...n,
    path: prefix === "" ? n.path : `${prefix}/${n.path}`,
    children: remapTreePaths(n.children, prefix),
  }));
}

export { buildFileTree };

/** `D:\work\recloud-platform` → "recloud-platform" (group/dialog titles). */
export function workspaceBaseName(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}
