// Workspace explorer rendered by VS Code's own AsyncDataTree (ported under
// packages/vs-tree). The widget owns expansion, virtual scrolling, keyboard
// navigation and selection; this file only supplies nodes, rows and commands.
import { useEffect, useMemo, useRef } from "react";

import { useVsTree } from "@laji/vs-tree/react/useVsTree";
import type { AsyncDataTree } from "@laji/vs-tree/vs/base/browser/ui/tree/asyncDataTree";
import type { IAsyncDataSource, ITreeNode, ITreeRenderer } from "@laji/vs-tree/vs/base/browser/ui/tree/tree";
import type { IListVirtualDelegate } from "@laji/vs-tree/vs/base/browser/ui/list/list";

import { setiIconFor, type DocTheme } from "../file-icons";

import type { TreeEntry } from "../../shared/desktop-messages";

export type GitMark = "added" | "untracked" | "modified" | "deleted" | "conflict";

export interface ExplorerTreeHandle {
  collapseAll(): void;
  /** Expand the ancestors and scroll `path` into view; false when it is not loaded. */
  reveal(path: string): Promise<boolean>;
  /** Re-read every expanded directory from disk, keeping expansion state. */
  refresh(): Promise<void>;
  /** Expand `dir`, its ancestors and its whole subtree (IDEA "Expand Selected"). */
  expandDeep(path: string): Promise<void>;
  /** Repaint rows in place (theme or Git decorations changed). */
  rerender(): void;
}

interface Props {
  /** Changing this rebuilds the tree from the root. */
  workspaceKey: string;
  rootName: string;
  activePath: string | null;
  theme: DocTheme;
  marks: Map<string, GitMark>;
  dirMarks: Map<string, GitMark>;
  /** Per-directory listing (the `files:tree` IPC the rest of the panel uses). */
  load(dir: string): Promise<TreeEntry[]>;
  /** Drop `.gitignore`d entries from every listing (Options → Hide ignored files). */
  hideIgnored: boolean;
  onOpenFile(path: string): void;
  onContextMenu(entry: TreeEntry, x: number, y: number): void;
  onSelectDir?(entry: TreeEntry): void;
  onHandle(handle: ExplorerTreeHandle): void;
}

const ROW_HEIGHT = 22;
const TEMPLATE_ID = "explorer-row";

interface RowTemplate {
  row: HTMLDivElement;
  icon: HTMLSpanElement;
  label: HTMLSpanElement;
  entry: TreeEntry | null;
}

/** Ancestor directories of a workspace-relative path, root first. */
function ancestorDirs(rel: string): string[] {
  const parts = rel.split("/").filter(Boolean);
  const out = [""];
  let acc = "";
  for (const part of parts) {
    acc = acc === "" ? part : `${acc}/${part}`;
    out.push(acc);
  }
  return out;
}

function dirnameOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

export function ExplorerTree(props: Props) {
  const { workspaceKey, rootName, activePath, theme, marks, dirMarks, load, onOpenFile, onContextMenu, onSelectDir, onHandle } = props;

  // Rows read props through a ref: the renderer must stay referentially stable,
  // otherwise the AsyncDataTree would be rebuilt on every keystroke elsewhere.
  const latest = useRef(props);
  latest.current = props;

  /** Same path ⇒ same object, so `reveal(element)` can find the node again. */
  const cache = useRef(new Map<string, TreeEntry>());
  /** Fresh listing per directory; `refresh()` clears it. */
  const listings = useRef(new Map<string, TreeEntry[]>());

  const root = useMemo<TreeEntry>(
    () => ({ name: rootName, path: "", kind: "dir", ignored: false }),
    [rootName],
  );

  useEffect(() => {
    cache.current = new Map();
    listings.current = new Map();
  }, [workspaceKey]);

  const intern = (raw: TreeEntry): TreeEntry => {
    const hit = cache.current.get(raw.path);
    if (hit === undefined) {
      cache.current.set(raw.path, raw);
      return raw;
    }
    hit.name = raw.name;
    hit.kind = raw.kind;
    hit.ignored = raw.ignored;
    return hit;
  };

  const loadDir = async (dir: string): Promise<TreeEntry[]> => {
    let cached = listings.current.get(dir);
    if (cached === undefined) {
      cached = (await latest.current.load(dir)).map(intern).sort(compareEntries);
      listings.current.set(dir, cached);
    }
    return latest.current.hideIgnored ? cached.filter((e) => !e.ignored) : cached;
  };

  const dataSource = useMemo<IAsyncDataSource<TreeEntry, TreeEntry>>(
    () => ({
      hasChildren: (e) => e.kind === "dir",
      getChildren: (e) => loadDir(e.path),
    }),
    [],
  );

  const delegate = useMemo<IListVirtualDelegate<TreeEntry>>(
    () => ({
      getHeight: () => ROW_HEIGHT,
      getTemplateId: () => TEMPLATE_ID,
    }),
    [],
  );

  const renderer = useMemo<ITreeRenderer<TreeEntry, void, RowTemplate>>(
    () => ({
      templateId: TEMPLATE_ID,
      renderTemplate: (container: HTMLElement): RowTemplate => {
        const row = document.createElement("div");
        row.className = "laji-tree-row";
        const icon = document.createElement("span");
        icon.className = "laji-tree-icon";
        const label = document.createElement("span");
        label.className = "laji-tree-label";
        row.append(icon, label);
        container.append(row);
        const template: RowTemplate = { row, icon, label, entry: null };
        row.addEventListener("click", () => {
          const entry = template.entry;
          if (entry === null) return;
          if (entry.kind === "dir") latest.current.onSelectDir?.(entry);
          else latest.current.onOpenFile(entry.path);
        });
        row.addEventListener("contextmenu", (e) => {
          const entry = template.entry;
          if (entry === null) return;
          e.preventDefault();
          e.stopPropagation();
          latest.current.onContextMenu(entry, e.clientX, e.clientY);
        });
        return template;
      },
      renderElement: (node: ITreeNode<TreeEntry, void>, _index: number, template: RowTemplate) => {
        const entry = node.element;
        template.entry = entry;
        const { activePath: active, theme: mode, marks: fileMarks, dirMarks: folderMarks } = latest.current;
        template.row.dataset.path = entry.path;
        // 缩进与折叠箭头都由 widget 负责（.monaco-tl-twistie / .monaco-tl-indent）。
        template.row.classList.toggle("ignored", entry.ignored);
        template.row.classList.toggle("active", entry.path === active);
        const mark = entry.kind === "dir" ? folderMarks.get(entry.path) : fileMarks.get(entry.path);
        template.row.classList.toggle("has-mark", mark !== undefined);
        template.row.dataset.mark = mark ?? "";
        template.label.textContent = entry.name;
        template.label.title = entry.path === "" ? entry.name : entry.path;
        if (entry.kind === "dir") {
          template.icon.className = `laji-tree-icon folder ${node.collapsed ? "" : "open"}`;
          template.icon.textContent = "";
          template.icon.style.color = "";
        } else {
          const glyph = setiIconFor(entry.path, mode as DocTheme);
          template.icon.className = "laji-tree-icon seti-ico";
          template.icon.textContent = glyph?.[0] ?? "";
          template.icon.style.color = glyph?.[1] === undefined || glyph[1] === "" ? "" : glyph[1];
        }
      },
      disposeTemplate: (template: RowTemplate) => {
        template.row.remove();
      },
    }),
    [],
  );

  const { containerRef, tree } = useVsTree<TreeEntry, TreeEntry>({
    dataSource,
    delegate,
    renderers: [renderer],
    input: workspaceKey === "" ? null : root,
    options: {
      identityProvider: { getId: (e) => e.path },
      keyboardNavigationLabelProvider: { getKeyboardNavigationLabel: (e) => e.name },
      accessibilityProvider: {
        getWidgetAriaLabel: () => "目录",
        getAriaLabel: (e) => e.name,
      },
      expandOnlyOnTwistieClick: false,
      horizontalScrolling: false,
      // VS Code's explorer indent is 8px per level; the widget adds 1/3 of it as the
      // gap between levels, which is what the tree.css twistie padding assumes.
      indent: 8,
    },
  });

  // Re-decoration only: repaint rows when the active file, marks or theme move.
  const treeRef = useRef<AsyncDataTree<TreeEntry, TreeEntry, void> | null>(null);
  treeRef.current = tree;
  useEffect(() => {
    treeRef.current?.rerender();
  }, [activePath, marks, dirMarks, theme]);

  useEffect(() => {
    const widget = treeRef.current;
    if (widget === null) return;
    const handle: ExplorerTreeHandle = {
      collapseAll: () => widget.collapseAll(),
      rerender: () => widget.rerender(),
      refresh: async () => {
        listings.current.clear();
        // `recursive` re-reads every expanded directory; node objects stay cached so
        // expansion state and `reveal(element)` keep working.
        await widget.updateChildren(root, true, true);
      },
      expandDeep: async (path: string) => {
        for (const dir of ancestorDirs(dirnameOf(path))) {
          const ancestor = dir === "" ? root : cache.current.get(dir);
          if (ancestor === undefined) return;
          if (dir !== "") await widget.expand(ancestor);
          await loadDir(dir);
        }
        // Bounded breadth-first walk: a huge tree must not walk the whole disk.
        const queue = [path];
        let budget = 300;
        while (queue.length > 0 && budget-- > 0) {
          const dir = queue.shift() as string;
          const node = dir === "" ? root : cache.current.get(dir);
          if (node === undefined) continue;
          await widget.expand(node);
          for (const entry of await loadDir(dir)) {
            if (entry.kind === "dir") queue.push(entry.path);
          }
        }
      },
      reveal: async (path: string) => {
        const dirs = ancestorDirs(dirnameOf(path));
        for (const dir of dirs) {
          const entry = dir === "" ? root : cache.current.get(dir);
          if (entry === undefined) return false;
          // Expanding is what makes AsyncDataTree fetch the children (lazy via IPC).
          if (dir !== "") await widget.expand(entry);
          await loadDir(dir);
        }
        const target = cache.current.get(path);
        if (target === undefined) return false;
        try {
          widget.reveal(target, 0.5);
        } catch {
          return false; // not in the model yet (parent collapsed asynchronously)
        }
        return true;
      },
    };
    onHandle(handle);
  }, [tree, root, onHandle]);

  return <div className="laji-explorer-tree" ref={containerRef} />;
}

/** VS Code's explorer order: directories first, then case-insensitive name. */
function compareEntries(a: TreeEntry, b: TreeEntry): number {
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}
