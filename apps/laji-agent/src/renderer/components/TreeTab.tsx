// Workspace explorer: lazy per-directory listing from the main process,
// `.gitignore`-aware (ignored entries dimmed), with a context menu to open the
// file in Monaco, open browser-viewable files externally, copy its path, attach
// it as an `@` mention or reveal it in the OS file manager.
//
// Header chrome follows the IntelliJ IDEA "Project" tool window: a view label plus
// the tool bar (New / Select Opened File / Collapse All / Expand Selected / Options /
// Hide). All buttons act on real state — see `collapseAll`, `expandSelected`,
// `locateOpenedFile` and the two small menus below.

import { useCallback, useEffect, useRef, useState } from "react";

import { isBrowserOpenablePath } from "@laji/ui/browser-openable";
import { Icon } from "@nerve-ext/webview/components/Icon";

import { BranchSwitcher } from "./BranchSwitcher";
import { ExplorerTree, type ExplorerTreeHandle } from "./ExplorerTree";
import { useDocTheme } from "./FileTypeIcon";
import { WorkspaceChip } from "./WorkspaceChip";

import type { TreeEntry } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";

interface Props {
  /** Changing this resets the tree (workspace switch). */
  workspaceKey: string;
  activePath: string | null;
  /** Expand ancestors when breadcrumb / external navigation changes. */
  revealDir?: string;
  onFocusDir?(dir: string): void;
  onOpenFile(path: string): void;
  onAttach(path: string): void;
  onError(message: string): void;
  /** Info toast (the tree topbar's branch switcher reports checkouts here). */
  onNotify?(message: string): void;
  /** Branch popup "Commit…" → open the bottom drawer's Commit tool window. */
  onOpenCommit?(): void;
  /** IDEA parity: the header's "Hide" button closes the tool window. */
  onHide?(): void;
}

interface MenuState {
  x: number;
  y: number;
  entry: TreeEntry;
}

/** VS Code explorer Git coloring (see `--vsc-git-*` in vscode-panel.css). */
type GitFileMark = "added" | "untracked" | "modified" | "deleted" | "conflict";

/** Merge rule for directories holding several marks: louder mark wins. */
const MARK_PRIORITY: Record<GitFileMark, number> = {
  conflict: 4,
  deleted: 3,
  modified: 2,
  untracked: 1,
  added: 1,
};

/** Porcelain two-letter code → tree mark, same semantics VS Code's SCM decorator uses. */
function markFromStatus(status: string): GitFileMark {
  if (status.includes("U")) return "conflict";
  if (status.includes("D")) return "deleted";
  if (status.includes("R")) return "modified";
  if (status.includes("?")) return "untracked";
  if (status.includes("A")) return "added";
  return "modified";
}

interface GitMarks {
  files: Map<string, GitFileMark>;
  /** Directories with any change beneath them (IDEA colors the folder too). */
  dirs: Map<string, GitFileMark>;
}

/** Small floating menu anchored to a header button (New / Options). */
type HeadMenu = { kind: "new" | "options"; x: number; y: number } | null;

function relDirname(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

/** Workspace display name shown on the tree's root row. */
function rootNameOf(workspaceKey: string): string {
  const trimmed = workspaceKey.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() ?? trimmed;
}

export function TreeTab({
  workspaceKey,
  activePath,
  revealDir,
  onFocusDir,
  onOpenFile,
  onAttach,
  onError,
  onNotify,
  onOpenCommit,
  onHide,
}: Props) {
  const t = useT();
  const theme = useDocTheme();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [headMenu, setHeadMenu] = useState<HeadMenu>(null);
  const [hideIgnored, setHideIgnored] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"file" | "dir">("file");
  const [busy, setBusy] = useState(false);
  const [gitMarks, setGitMarks] = useState<GitMarks>({ files: new Map(), dirs: new Map() });
  const gitFetch = useRef({ at: 0, inflight: false });
  const rootRef = useRef<HTMLDivElement>(null);
  /** The widget owns loading, caching and expansion; we only steer it. */
  const treeRef = useRef<ExplorerTreeHandle | null>(null);
  const [treeReady, setTreeReady] = useState(false);
  /** Directory a "New file/dir" lands in: the last row the user touched. */
  const selectedDirRef = useRef("");
  /** Directories already reported, so automatic loads do not spam the error stack. */
  const failedLoads = useRef(new Set<string>());

  /** `git status --porcelain` → per-file marks + colored ancestor dirs. Throttled:
   *  every tree `load()` nudges it, but at most once per 2s; `force` bypasses. */
  const refreshGitMarks = useCallback(async (force = false) => {
    const s = gitFetch.current;
    const now = Date.now();
    if (s.inflight || (!force && now - s.at < 2000)) return;
    s.at = now;
    s.inflight = true;
    try {
      const res = await invoke("git:status", {});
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
  }, []);

  /** `silent` marks *automatic* loads (workspace mount, reveal/locate of the agent's
   * current path): a missing directory there is a routine race (the agent just touched
   * a path that does not exist on disk) and must not balloon into the persistent
   * error stack — the timeline already shows the tool failure. Only loads a user
   * action triggered (expand click, refresh, expand-selected) report. */
  const load = useCallback(
    async (dir: string): Promise<TreeEntry[]> => {
      try {
        const entries = (await invoke("files:tree", { dir })) as TreeEntry[];
        failedLoads.current.delete(dir);
        void refreshGitMarks();
        return entries;
      } catch (e) {
        // 自动加载（挂载工作区、跟随当前文件）撞上刚被删的目录是常态：同一目录只报一次。
        if (!failedLoads.current.has(dir)) {
          failedLoads.current.add(dir);
          onError(t("tree.loadError", { detail: e instanceof Error ? e.message : String(e) }));
        }
        return [];
      }
    },
    [onError, t, refreshGitMarks],
  );

  // Keep Git marks fresh even without tree interactions (agent writes, commits in the
  // Commit tool window, branch switches). Shares the cached `git:status` snapshot with
  // the activity-bar badge — same channel, same params — so one spawn per ~10 s serves
  // both, and the panels that open in between read it for free.
  useEffect(() => {
    if (workspaceKey === "") return;
    void refreshGitMarks(true);
    const timer = window.setInterval(() => void refreshGitMarks(), 10_000);
    return () => window.clearInterval(timer);
  }, [workspaceKey, refreshGitMarks]);

  // 换工作区后，旧根下的「上次选中的目录」和失败记录都失效：不清掉会让「新建文件」
  // 落到新工作区里不存在的相对路径上，并复用上个工作区的报错去重集合。
  useEffect(() => {
    selectedDirRef.current = "";
    failedLoads.current.clear();
  }, [workspaceKey]);

  useEffect(() => {
    if (!menu && !headMenu) return;
    const close = () => {
      setMenu(null);
      setHeadMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", close);
    };
  }, [menu, headMenu]);

  const onTreeHandle = useCallback((handle: ExplorerTreeHandle) => {
    treeRef.current = handle;
    setTreeReady(true);
  }, []);

  // 忽略项过滤在组件内完成，切换后只需重读已展开的目录。
  const ignoreSettled = useRef(false);
  useEffect(() => {
    if (!ignoreSettled.current) {
      ignoreSettled.current = true;
      return;
    }
    void treeRef.current?.refresh();
  }, [hideIgnored]);

  /** Reveal `rel` and flash its row (IDEA "Select Opened File"). */
  const locate = useCallback(async (rel: string) => {
    const handle = treeRef.current;
    if (handle === null) return;
    await handle.reveal(rel);
    // 等 widget 把新行渲染出来再滚动/高亮。
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(rel)}"]`);
    if (row === null || row === undefined) return;
    row.scrollIntoView({ block: "center" });
    row.classList.add("laji-tree-row-flash");
    window.setTimeout(() => row.classList.remove("laji-tree-row-flash"), 700);
  }, []);

  /** Follow the active document — a plain file or the diff of a changed file — so its row is
   * expanded, scrolled to and flagged without pressing "Select Opened File" first. */
  const locatedPathRef = useRef<string | null>(null);
  useEffect(() => {
    if (!treeReady) return;
    if (activePath === null || locatedPathRef.current === activePath) return;
    locatedPathRef.current = activePath;
    void locate(activePath);
  }, [activePath, locate, treeReady]);

  useEffect(() => {
    if (!treeReady || revealDir === undefined) return;
    void locate(revealDir);
  }, [revealDir, locate, treeReady]);

  /** Collapse every directory (IDEA keeps only the roots visible). */
  const collapseAll = useCallback(() => {
    void treeRef.current?.collapseAll();
  }, []);

  /** Menus hang off a title action, so clamp them to the window's right edge. */
  const menuX = (r: DOMRect) => Math.min(r.left, window.innerWidth - 216);

  /** Expand the focused directory fully — ancestors, the node itself, and its subtree. */
  const expandSelected = useCallback(async () => {
    const target = activePath !== null ? relDirname(activePath) : (revealDir ?? "");
    await treeRef.current?.expandDeep(target);
  }, [activePath, revealDir]);

  /** Reload every expanded directory (Options → Refresh). */
  const refresh = useCallback(async () => {
    await treeRef.current?.refresh();
    void refreshGitMarks(true);
  }, [refreshGitMarks]);

  const createEntry = useCallback(
    async (kind: "file" | "dir", name: string) => {
      const clean = name.trim();
      if (clean === "" || busy) return;
      setBusy(true);
      try {
        const fallback = activePath !== null ? relDirname(activePath) : "";
        const dir = selectedDirRef.current !== "" ? selectedDirRef.current : fallback;
        await invoke("files:create", { dir, name: clean, kind });
        await treeRef.current?.refresh();
        setNewName("");
        setHeadMenu(null);
        const created = dir === "" ? clean : `${dir}/${clean}`;
        if (kind === "file") onOpenFile(created);
        else void locate(created);
      } catch (e) {
        onError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [activePath, busy, locate, onError, onOpenFile],
  );

  if (workspaceKey === "") return <div className="nd-panel-empty">{t("tree.noWorkspace")}</div>;

  return (
    <div className="nd-tree-wrap" ref={rootRef}>
      {/* IDEA 项目工具窗顶部：工作区徽章 + Git 分支切换（"目录"头之上的一行） */}
      <div className="nd-tree-topbar">
        <WorkspaceChip path={workspaceKey} />
        <BranchSwitcher
          workspaceKey={workspaceKey}
          onNotify={(message) => onNotify?.(message)}
          onError={onError}
          onOpenCommit={onOpenCommit}
        />
      </div>
      <div className="nd-tree-head">
        <span className="nd-tree-head-view">
          <span className="nd-tree-head-label">{t("panel.tree")}</span>
          <Icon name="chevron" size={11} className="nd-tree-head-caret" />
        </span>
        <span className="nd-tree-head-actions">
          {/* VS Code Explorer title actions: New File / New Folder / Refresh / Collapse All / ... / close. */}
          <button
            type="button"
            className="nd-th-btn"
            data-tip={t("tree.actionNewFile")}
            onClick={(e) => {
              e.stopPropagation();
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setNewKind("file");
              setNewName("");
              setHeadMenu({ kind: "new", x: menuX(r), y: r.bottom + 4 });
            }}
          >
            <i className="codicon codicon-new-file" aria-hidden />
          </button>
          <button
            type="button"
            className="nd-th-btn"
            data-tip={t("tree.actionNewFolder")}
            onClick={(e) => {
              e.stopPropagation();
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setNewKind("dir");
              setNewName("");
              setHeadMenu({ kind: "new", x: menuX(r), y: r.bottom + 4 });
            }}
          >
            <i className="codicon codicon-new-folder" aria-hidden />
          </button>
          <button type="button" className="nd-th-btn" data-tip={t("tree.refresh")} onClick={() => void refresh()}>
            <i className="codicon codicon-refresh" aria-hidden />
          </button>
          <button type="button" className="nd-th-btn" data-tip={t("tree.collapseAll")} onClick={collapseAll}>
            <i className="codicon codicon-collapse-all" aria-hidden />
          </button>
          <button
            type="button"
            className="nd-th-btn"
            data-tip={t("tree.moreActions")}
            onClick={(e) => {
              e.stopPropagation();
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setHeadMenu({ kind: "options", x: menuX(r), y: r.bottom + 4 });
            }}
          >
            <i className="codicon codicon-more" aria-hidden />
          </button>
          <button type="button" className="nd-th-btn" data-tip={t("tree.hide")} onClick={() => onHide?.()}>
            <i className="codicon codicon-close" aria-hidden />
          </button>
        </span>
      </div>

      <div className="nd-tree">
        {/* 目录树用 VS Code 的 tree widget（packages/vs-tree），不再手写递归。 */}
        <ExplorerTree
          key={workspaceKey}
          workspaceKey={workspaceKey}
          rootName={rootNameOf(workspaceKey)}
          activePath={activePath}
          theme={theme}
          marks={gitMarks.files}
          dirMarks={gitMarks.dirs}
          load={load}
          hideIgnored={hideIgnored}
          onOpenFile={onOpenFile}
          onContextMenu={(entry, x, y) => setMenu({ x, y, entry })}
          onSelectDir={(entry) => {
            selectedDirRef.current = entry.kind === "dir" ? entry.path : relDirname(entry.path);
            onFocusDir?.(selectedDirRef.current);
          }}
          onHandle={onTreeHandle}
        />

        {headMenu?.kind === "new" ? (
          <div className="nd-tree-menu" style={{ left: headMenu.x, top: headMenu.y }} role="menu" onClick={(e) => e.stopPropagation()}>
            <div className="nd-tree-menu-new">
              <input
                value={newName}
                autoFocus
                spellCheck={false}
                placeholder={newKind === "dir" ? t("tree.newDirPlaceholder") : t("tree.newFilePlaceholder")}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createEntry(newKind, newName);
                }}
              />
            </div>
            <button type="button" className={`nd-tree-menu-item ${newKind === "file" ? "on" : ""}`} onClick={() => setNewKind("file")}>
              <i className="codicon codicon-new-file" aria-hidden />
              {t("tree.newFile")}
            </button>
            <button type="button" className={`nd-tree-menu-item ${newKind === "dir" ? "on" : ""}`} onClick={() => setNewKind("dir")}>
              <i className="codicon codicon-new-folder" aria-hidden />
              {t("tree.newDir")}
            </button>
          </div>
        ) : null}

        {headMenu?.kind === "options" ? (
          <div className="nd-tree-menu" style={{ left: headMenu.x, top: headMenu.y }} role="menu" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="nd-tree-menu-item"
              disabled={activePath === null}
              onClick={() => {
                setHeadMenu(null);
                if (activePath !== null) void locate(activePath);
              }}
            >
              <i className="codicon codicon-target" aria-hidden />
              {t("tree.selectOpened")}
            </button>
            <button
              type="button"
              className="nd-tree-menu-item"
              onClick={() => {
                setHeadMenu(null);
                void expandSelected();
              }}
            >
              <i className="codicon codicon-folder-opened" aria-hidden />
              {t("tree.expandSelected")}
            </button>
            <button
              type="button"
              className={`nd-tree-menu-item ${hideIgnored ? "on" : ""}`}
              onClick={() => setHideIgnored((v) => !v)}
            >
              <i className={hideIgnored ? "codicon codicon-eye-closed" : "codicon codicon-eye"} aria-hidden />
              {t("tree.hideIgnored")}
            </button>
          </div>
        ) : null}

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
            {menu.entry.kind === "file" && isBrowserOpenablePath(menu.entry.path) && (
              <button
                onClick={() => {
                  void invoke("files:openInBrowser", { path: menu.entry.path });
                  setMenu(null);
                }}
              >
                {t("tree.openBrowser")}
              </button>
            )}
            <button
              onClick={() => {
                const rel = menu.entry.path;
                void invoke("files:resolvePath", { path: rel }).then(
                  (abs) => navigator.clipboard.writeText(abs),
                  () => navigator.clipboard.writeText(rel),
                );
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
    </div>
  );
}
