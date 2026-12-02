// Workspace explorer: lazy per-directory listing from the main process,
// `.gitignore`-aware (ignored entries dimmed), with a context menu to open the
// file in Monaco, copy its path, attach it as an `@` mention or reveal it in the
// OS file manager.

import { useCallback, useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { TreeEntry } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";

interface Props {
  /** Changing this resets the tree (workspace switch). */
  workspaceKey: string;
  activePath: string | null;
  onOpenFile(path: string): void;
  onAttach(path: string): void;
  onError(message: string): void;
}

interface MenuState {
  x: number;
  y: number;
  entry: TreeEntry;
}

export function TreeTab({ workspaceKey, activePath, onOpenFile, onAttach, onError }: Props) {
  const t = useT();
  const [children, setChildren] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [menu, setMenu] = useState<MenuState | null>(null);

  const load = useCallback(
    async (dir: string) => {
      try {
        const entries = await invoke("files:tree", { dir });
        setChildren((prev) => ({ ...prev, [dir]: entries }));
      } catch (e) {
        onError(t("tree.loadError", { detail: e instanceof Error ? e.message : String(e) }));
      }
    },
    [onError, t],
  );

  useEffect(() => {
    setChildren({});
    setExpanded(new Set([""]));
    if (workspaceKey !== "") void load("");
  }, [workspaceKey, load]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", close);
    };
  }, [menu]);

  const toggle = (entry: TreeEntry) => {
    const next = new Set(expanded);
    if (next.has(entry.path)) next.delete(entry.path);
    else {
      next.add(entry.path);
      if (!(entry.path in children)) void load(entry.path);
    }
    setExpanded(next);
  };

  if (workspaceKey === "") return <div className="nd-panel-empty">{t("tree.noWorkspace")}</div>;

  const renderLevel = (dir: string, depth: number) => {
    const entries = children[dir];
    if (entries === undefined) return <li className="nd-empty-hint">{t("sidebar.tasks.loading")}</li>;
    if (entries.length === 0) return <li className="nd-empty-hint">{t("tree.empty")}</li>;
    return entries.map((entry) => (
      <li key={entry.path}>
        <button
          className={`nd-tree-row ${entry.ignored ? "ignored" : ""} ${entry.path === activePath ? "active" : ""}`}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => (entry.kind === "dir" ? toggle(entry) : onOpenFile(entry.path))}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, entry });
          }}
          title={entry.path}
        >
          <Icon name="chevron" size={11} className={`chev ${entry.kind === "dir" ? (expanded.has(entry.path) ? "open" : "") : "hidden"}`} />
          <Icon name={entry.kind === "dir" ? "file" : "file"} size={11} />
          <span>{entry.name}</span>
        </button>
        {entry.kind === "dir" && expanded.has(entry.path) && <ul>{renderLevel(entry.path, depth + 1)}</ul>}
      </li>
    ));
  };

  return (
    <div className="nd-tree">
      <ul>{renderLevel("", 0)}</ul>
      {menu && (
        <div className="nd-context-menu" style={{ left: menu.x, top: menu.y }} role="menu">
          {menu.entry.kind === "file" && (
            <button
              onClick={() => {
                onOpenFile(menu.entry.path);
                setMenu(null);
              }}
            >
              {t("tree.open")}
            </button>
          )}
          <button
            onClick={() => {
              void navigator.clipboard.writeText(menu.entry.path);
              setMenu(null);
            }}
          >
            {t("tree.copyPath")}
          </button>
          {menu.entry.kind === "file" && (
            <button
              onClick={() => {
                onAttach(menu.entry.path);
                setMenu(null);
              }}
            >
              {t("tree.attach")}
            </button>
          )}
          <button
            onClick={() => {
              void invoke("files:revealInFolder", { path: menu.entry.path });
              setMenu(null);
            }}
          >
            {t("tree.reveal")}
          </button>
        </div>
      )}
    </div>
  );
}
