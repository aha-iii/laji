// Workspace explorer: lazy per-directory listing from the host process, with
// IDEA-style Git status coloring (new = green, modified = blue, conflict = red).

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@laji/ui/components/Icon";

import { useWorkbenchHost } from "../host";
import type { TreeEntry } from "../types";

interface Props {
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

/** IDEA project-tree Git coloring: new (incl. untracked) / modified / conflict. */
type GitFileMark = "added" | "modified" | "conflict";

/** Merge rule for directories holding several marks: conflict > modified > added. */
const MARK_PRIORITY: Record<GitFileMark, number> = { conflict: 2, modified: 1, added: 0 };

/** Porcelain two-letter code → IDEA tree mark. Untracked/new = added, unmerged = conflict. */
function markFromStatus(status: string): GitFileMark {
  if (status.includes("?") || status.includes("A")) return "added";
  if (status.includes("U")) return "conflict";
  return "modified";
}

interface GitMarks {
  files: Map<string, GitFileMark>;
  /** Directories with any change beneath them (IDEA colors the folder too). */
  dirs: Map<string, GitFileMark>;
}

const EMPTY_MARKS: GitMarks = { files: new Map(), dirs: new Map() };

export function TreeTab({ workspaceKey, activePath, onOpenFile, onAttach, onError }: Props) {
  const { invoke, t } = useWorkbenchHost();
  const [children, setChildren] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [gitMarks, setGitMarks] = useState<GitMarks>(EMPTY_MARKS);
  const gitFetch = useRef({ at: 0, inflight: false });

  /** `git status --porcelain` → per-file marks + colored ancestor dirs. Throttled:
   *  every tree `load()` nudges it, but at most once per 2s; `force` bypasses. */
  const refreshGitMarks = useCallback(
    async (force = false) => {
      const s = gitFetch.current;
      const now = Date.now();
      if (s.inflight || (!force && now - s.at < 2000)) return;
      s.at = now;
      s.inflight = true;
      try {
        const res = (await invoke("git:status", {})) as { isRepo: boolean; changes: Array<{ path: string; status: string }> };
        const files = new Map<string, GitFileMark>();
        const dirs = new Map<string, GitFileMark>();
        if (res.isRepo) {
          for (const ch of res.changes) {
            const mark = markFromStatus(ch.status);
            files.set(ch.path, mark);
            const segs = ch.path.split("/");
            for (let i = 1; i < segs.length; i += 1) {
              const d = segs.slice(0, i).join("/");
              const prev = dirs.get(d);
              if (prev === undefined || MARK_PRIORITY[mark] > MARK_PRIORITY[prev]) dirs.set(d, mark);
            }
          }
        }
        setGitMarks({ files, dirs });
      } catch {
        /* not a repo / git missing: the tree simply stays unmarked */
      } finally {
        s.inflight = false;
      }
    },
    [invoke],
  );

  const load = useCallback(
    async (dir: string) => {
      try {
        const entries = (await invoke("files:tree", { dir })) as TreeEntry[];
        setChildren((prev) => ({ ...prev, [dir]: entries }));
        void refreshGitMarks();
      } catch (e) {
        onError(t("tree.loadError", { detail: e instanceof Error ? e.message : String(e) }));
      }
    },
    [invoke, onError, t, refreshGitMarks],
  );

  useEffect(() => {
    setChildren({});
    setExpanded(new Set([""]));
    if (workspaceKey !== "") void load("");
  }, [workspaceKey, load]);

  // Keep Git marks fresh even without tree interactions (agent writes, commits) —
  // a local `git status` every 8s is cheap.
  useEffect(() => {
    if (workspaceKey === "") return;
    void refreshGitMarks(true);
    const timer = window.setInterval(() => void refreshGitMarks(), 8000);
    return () => window.clearInterval(timer);
  }, [workspaceKey, refreshGitMarks]);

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

  /** Row color class: file mark from `git status`, dir mark from its subtree. */
  const gitClass = (entry: TreeEntry): string => {
    const mark = entry.kind === "file" ? gitMarks.files.get(entry.path) : gitMarks.dirs.get(entry.path);
    return mark === undefined ? "" : `nd-tree-git-${mark}`;
  };

  if (workspaceKey === "") return <div className="nd-panel-empty">{t("tree.noWorkspace")}</div>;

  const renderLevel = (dir: string, depth: number) => {
    const entries = children[dir];
    // Directory contents not loaded yet: stay quiet — no "loading" placeholder (avoids flicker).
    if (entries === undefined) return null;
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
          <Icon name={entry.kind === "dir" ? "layers" : "file"} size={11} />
          <span className={`nd-tree-name ${gitClass(entry)}`.trim()}>{entry.name}</span>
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
