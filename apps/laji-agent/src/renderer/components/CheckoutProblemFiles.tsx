// Shared blocked-files tree for the "Git Checkout Problem" dialog — the Git tool
// window (GitLogTab) and the topbar branch switcher (BranchSwitcher) both show
// one, so the IDEA-style body lives here once: push-dialog rows with M/D chips,
// click a file → worktree diff, right-click → Show Diff / Rollback (call sites
// own the menu and the confirm dialog).
import { Fragment, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { buildFileTree, filesUnder, type FileTreeNode } from "../git-file-tree";

interface Props {
  files: string[];
  /** Porcelain status per path ("M ", "D ", "??") — chips fall back to "M". */
  status: Record<string, string>;
  onOpenDiff(path: string): void;
  onMenu(path: string, x: number, y: number): void;
}

export function CheckoutProblemFiles({ files, status, onOpenDiff, onMenu }: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const renderNodes = (nodes: FileTreeNode[], depth: number): React.ReactNode[] =>
    nodes.map((node) => {
      if (node.dir) {
        const open = !collapsed.has(node.path);
        const n = filesUnder(node).length;
        return (
          <Fragment key={node.path}>
            <button
              type="button"
              className="nd-push-dir"
              style={{ paddingLeft: 6 + depth * 14 }}
              title={node.path}
              onClick={() =>
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(node.path)) next.delete(node.path);
                  else next.add(node.path);
                  return next;
                })
              }
            >
              <Icon name="chevron" size={10} className={`chev ${open ? "open" : ""}`} />
              <Icon name="folder" size={12} />
              <span>{node.label}</span>
              <span className="nd-push-dir-count">
                {n} {n === 1 ? "file" : "files"}
              </span>
            </button>
            {open ? renderNodes(node.children, depth + 1) : null}
          </Fragment>
        );
      }
      const st = (status[node.path] ?? "M").charAt(0).toUpperCase();
      return (
        <button
          type="button"
          className="nd-push-file"
          key={node.path}
          title={node.path}
          style={{ paddingLeft: 6 + depth * 14 + 18 }}
          onClick={() => onOpenDiff(node.path)}
          onContextMenu={(e) => {
            e.preventDefault();
            onMenu(node.path, e.clientX, e.clientY);
          }}
        >
          <span className={`nd-push-file-status st-${st}`}>{st}</span>
          <span className={`nd-push-file-path st-${st}`}>{node.label}</span>
        </button>
      );
    });
  return <div className="nd-git-problem-tree">{renderNodes(buildFileTree(files), 0)}</div>;
}
