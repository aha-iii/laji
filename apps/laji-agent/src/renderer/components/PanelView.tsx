// Right-hand panel: tabs for the Monaco file/diff viewer, the terminal and the
// workspace explorer, plus a drag handle for the width.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { EditorContext } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import type { RunView } from "@laji/client-core/shared/model";
import type { RunArtifact } from "@nerve-ext/webview/run-artifacts";

import { useT } from "../i18n";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { PlanChoice } from "@laji/client-core/shared/messages";

import { isImagePath } from "@laji/client-core/shared/prompt";

import { capPanelWidthPx, defaultOpenPanelWidthPx } from "../panel-editor-layout";
import { NotificationCenter } from "./NotificationCenter";
import type { DrawerTab, OpenDoc, PanelTab } from "../state/desktop";
import { usePanelPathNav } from "../hooks/usePanelPathNav";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import { PanelPathBreadcrumb, relDirname } from "./PanelPathBreadcrumb";
import type { PanelPathNavEntry } from "../hooks/usePanelPathNav";
import { PanelTerminalPanel } from "./PanelTerminalPanel";
import { SessionArtifactsPanel } from "@nerve-ext/webview/components/SessionArtifactsPanel";
import { useArtifactBackfill } from "./useArtifactBackfill";
import { subscribeActiveTurn } from "@laji/ui/active-turn-bus";
import { rollupRunChanges } from "@laji/client-core/shared/reducer";
import { reviewPathsFromFiles } from "@laji/ui/components/StreamRunChanges";
import { TreeTab } from "./TreeTab";

const MIN_WIDTH_PX = 300;
/** Notification centre width: one IDEA card column, not a half-window sheet. */
const NOTIFICATIONS_WIDTH_PX = 396;
/** 聊天列的下限：低于这个宽度，正文、变更行、底部状态条都会开始被裁。 */
const CHAT_MIN_WIDTH_PX = 360;
const MAX_WIDTH_RATIO = 0.9;

interface Props {
  tab: PanelTab;
  docs: OpenDoc[];
  activeDocId: string | null;
  theme: "light" | "dark";
  workspaceKey: string;
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  /** Git log / commit live in the bottom drawer (the strip's VCS pair opens it). */
  onDrawerTab(tab: DrawerTab): void;
  onClose(): void;
  onActivateDoc(id: string): void;
  onCloseDoc(id: string): void;
  onOpenFile(path: string): void;
  onAttach(path: string): void;
  onError(message: string): void;
  /** 文件面板左栏（工作区目录树）是否展开；持久化在 settings 里，记住用户上次选择。 */
  treeOpen?: boolean;
  onTreeOpen?(open: boolean): void;
  /** Info toast (the tree topbar's branch switcher reports checkouts here). */
  onNotify(message: string): void;
  onDecidePlan?(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onUpdatePlanDocDraft?(id: string, draftMarkdown: string): void;
  onSetPlanDocEditing?(id: string, editing: boolean): void;
  /** 产物页签：会话内全部轮次（面板自己合并）、当前轮、媒体 URL 解析器。 */
  runs?: readonly RunView[];
  currentRun?: RunView | null;
  mediaSrc?(rel: string): string;
  /** 产物卡左键：一律交给宿主弹预览层（媒体播、文档读）。 */
  onPreviewArtifact?(artifact: RunArtifact): void;
  /** 在系统文件管理器里定位一个工作区相对路径。 */
  onRevealPath?(rel: string): void;
  /** 交给系统浏览器/关联程序看：html、pdf 这些在应用内打开只会进编辑器。 */
  onOpenInBrowser?(rel: string): void;
  /** 变更行的「查看差异」：和主工作台的文件变更卡同一条基线。 */
  onOpenDiffFile?(rel: string): void;
  onOpenRunReview?(runId: string, checkpointId: string, paths: string[], surface?: "panel" | "dialog"): void;
  /** 「查看简介」要的文件大小，读不到返回 null。 */
  onFileInfo?(rel: string): Promise<{ sizeBytes: number } | null>;
  /** 把工作区相对路径换成绝对路径，简介里要拿得走。 */
  onResolvePath?(rel: string): Promise<string | null>;
  /** 图片右键：原生另存框。 */
  onSaveImage?(rel: string): void;
  /** 产物页签里点某一轮：回会话里定位到它。 */
  onLocateRun?(runId: string): void;
  /** 产物页签里点子智能体行：打开那个子会话。 */
  onOpenSubagent?(childRunId: string): void;
  onOpenPlan?(payload: { callId: string; title: string; markdown: string; runId?: string }): void;
  onSubmitPrompt?(prompt: string): void;
}

function activeDocPath(doc: OpenDoc | null): string | null {
  if (doc === null) return null;
  if (doc.kind === "file") return doc.path;
  if (doc.kind === "diff") return doc.path;
  // 计划文档打开的就是归档文件本身，返回它目录树才能「定位当前文件」到那一行。
  if (doc.kind === "plan") return doc.virtualPath;
  return null;
}

function breadcrumbFromDoc(doc: OpenDoc | null, treeFocusDir: string): { rel: string; endsWithFile: boolean; entry: PanelPathNavEntry } {
  if (doc?.kind === "file") {
    return { rel: doc.path, endsWithFile: true, entry: { rel: doc.path, kind: "file" } };
  }
  if (doc?.kind === "diff" && doc.path) {
    return { rel: doc.path, endsWithFile: true, entry: { rel: doc.path, kind: "file" } };
  }
  if (doc?.kind === "plan") {
    return { rel: doc.virtualPath, endsWithFile: true, entry: { rel: doc.virtualPath, kind: "file" } };
  }
  return { rel: treeFocusDir, endsWithFile: false, entry: { rel: treeFocusDir, kind: "dir" } };
}

export function PanelView(props: Props) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  /** Last width the user dragged to, before the chat-floor cap — re-applied on window resize. */
  const dragWidth = useRef<number | null>(null);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    dragging.current = true;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  useEffect(() => {
    const bodyWidth = () => ref.current?.parentElement?.clientWidth ?? window.innerWidth;
    const applyWidth = (width: number) => {
      const el = ref.current;
      if (!el) return;
      el.style.width = `${capPanelWidthPx(width, bodyWidth(), MIN_WIDTH_PX)}px`;
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging.current) return;
      dragWidth.current = Math.min(window.innerWidth * MAX_WIDTH_RATIO, Math.max(MIN_WIDTH_PX, window.innerWidth - e.clientX));
      applyWidth(dragWidth.current);
    };
    const onUp = () => {
      dragging.current = false;
    };
    // Shrinking the window re-caps a hand-set width; growing restores it up to the cap.
    const onResize = () => {
      if (dragWidth.current !== null) applyWidth(dragWidth.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const editorDocsForPath = props.docs.filter((d) => d.kind === "file" || d.kind === "plan");
  const pathDoc =
    props.docs.find((d) => d.id === props.activeDocId && (d.kind === "file" || d.kind === "plan")) ??
    editorDocsForPath.at(-1) ??
    null;
  const activeDoc = pathDoc;
  /** The doc whose id is actually active — a diff wins over the last file tab, so the tree can follow it. */
  const focusedDoc = props.docs.find((d) => d.id === props.activeDocId) ?? null;
  /** Path of the document shown in the Files editor pane (never a diff). */
  const editorPath = activeDocPath(activeDoc);
  /** Path the file tree locates: a changed file's diff counts, so "view diff" also finds the row. */
  const activePath = (focusedDoc?.kind === "diff" ? (focusedDoc.path ?? null) : null) ?? editorPath;
  const [treeFocusDir, setTreeFocusDir] = useState("");
  /** Breadcrumb dir pick while a file tab is open (left tree follows this). */
  const [filesBrowseDir, setFilesBrowseDir] = useState<string | null>(null);

  useEffect(() => {
    if (activePath) {
      setTreeFocusDir(relDirname(activePath));
      setFilesBrowseDir(null);
    }
  }, [activePath]);

  // 换工作区后旧的浏览目录在新根下不存在：清掉，避免拿旧相对路径去展开并报找不到。
  useEffect(() => {
    setTreeFocusDir("");
    setFilesBrowseDir(null);
  }, [props.workspaceKey]);

  const filesBreadcrumb = useMemo(() => {
    if (filesBrowseDir !== null) {
      return { rel: filesBrowseDir, endsWithFile: false, entry: { rel: filesBrowseDir, kind: "dir" as const } };
    }
    return breadcrumbFromDoc(activeDoc, treeFocusDir);
  }, [activeDoc, filesBrowseDir, treeFocusDir]);

  const treeBreadcrumb = useMemo((): { rel: string; endsWithFile: boolean; entry: PanelPathNavEntry } => {
    if (activePath) {
      return { rel: activePath, endsWithFile: true, entry: { rel: activePath, kind: "file" } };
    }
    return { rel: treeFocusDir, endsWithFile: false, entry: { rel: treeFocusDir, kind: "dir" } };
  }, [activePath, treeFocusDir]);

  const { onOpenFile } = props;
  const applyPathNav = useCallback(
    (target: PanelPathNavEntry) => {
      if (target.kind === "file") {
        onOpenFile(target.rel);
        setTreeFocusDir(relDirname(target.rel));
        setFilesBrowseDir(null);
      } else {
        setTreeFocusDir(target.rel);
        setFilesBrowseDir(target.rel);
      }
    },
    [onOpenFile],
  );

  const applyTreePathNav = useCallback(
    (target: PanelPathNavEntry) => {
      if (target.kind === "file") {
        onOpenFile(target.rel);
        setTreeFocusDir(relDirname(target.rel));
        setFilesBrowseDir(null);
      } else {
        setTreeFocusDir(target.rel);
      }
    },
    [onOpenFile],
  );

  const filesNav = usePanelPathNav({ entry: filesBreadcrumb.entry, onApply: applyPathNav });
  const treeNav = usePanelPathNav({ entry: treeBreadcrumb.entry, onApply: applyTreePathNav });

  const revealDir = treeFocusDir || (activePath ? relDirname(activePath) : "");

  const editorDocs = props.docs.filter((d) => d.kind === "file" || d.kind === "plan");
  const filesActiveDocId = editorDocs.find((d) => d.id === props.activeDocId)?.id ?? editorDocs.at(-1)?.id ?? null;

  /** Mount terminal once user opens the tab (avoid xterm init while `display:none`). */
  const [terminalMounted, setTerminalMounted] = useState(props.tab === "terminal");
  const [panelMaximized, setPanelMaximized] = useState(false);
  const savedWidthRef = useRef<string>("");
  useEffect(() => {
    if (props.tab === "terminal") setTerminalMounted(true);
  }, [props.tab]);

  useEffect(() => {
    const el = ref.current;
    if (!el || props.tab !== "files") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (panelMaximized) {
      if (!savedWidthRef.current) {
        savedWidthRef.current = el.style.width || `${Math.round(el.getBoundingClientRect().width)}px`;
      }
      el.classList.add("is-animating");
      const applyMax = () => {
        const parentW = el.parentElement?.clientWidth ?? window.innerWidth;
        el.style.width = `${Math.max(MIN_WIDTH_PX, parentW)}px`;
      };
      requestAnimationFrame(applyMax);
      timer = setTimeout(() => el.classList.remove("is-animating"), 260);
      window.addEventListener("resize", applyMax);
      return () => {
        if (timer) clearTimeout(timer);
        window.removeEventListener("resize", applyMax);
      };
    } else if (savedWidthRef.current) {
      el.classList.add("is-animating");
      const targetW = savedWidthRef.current;
      savedWidthRef.current = "";
      requestAnimationFrame(() => {
        el.style.width = targetW;
      });
      timer = setTimeout(() => el.classList.remove("is-animating"), 260);
      return () => {
        if (timer) clearTimeout(timer);
      };
    }
  }, [panelMaximized, props.tab]);

  useEffect(() => {
    if (props.tab !== "files") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setPanelMaximized((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.tab]);

  /** Files tab: the header "Hide" collapses the tree pane only — the editor stays.
   *  目录树开合是持久偏好（settings.panelFileTreeOpen）：打开文件只看内容，用户展开过就一直展开。
   *  计划文档需要整宽，每次切到它先按收起显示，但不改用户的偏好。 */
  const treeOpenPref = props.treeOpen ?? false;
  /** `null` = 跟随偏好；打开新文档时清空，让计划文档重新整宽。 */
  const [treeOpenOverride, setTreeOpenOverride] = useState<boolean | null>(null);
  const treePaneHidden = !(treeOpenOverride ?? (activeDoc?.kind === "plan" ? false : treeOpenPref));
  const changeTreePane = useCallback(
    (open: boolean) => {
      setTreeOpenOverride(open);
      if (open !== treeOpenPref) props.onTreeOpen?.(open);
    },
    [props.onTreeOpen, treeOpenPref],
  );
  useEffect(() => {
    setTreeOpenOverride(null);
  }, [activeDoc?.id]);

  /** Draggable tree/editor split (IDEA parity): tree pane width in px. */
  const [treeWidth, setTreeWidth] = useState<number | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);
  const splitDrag = useRef(false);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!splitDrag.current) return;
      const left = paneRef.current?.getBoundingClientRect().left ?? 0;
      const max = (ref.current?.clientWidth ?? window.innerWidth) * 0.7;
      setTreeWidth(Math.min(max, Math.max(140, e.clientX - left)));
    };
    const onUp = () => {
      splitDrag.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  useEffect(() => {
    if (props.tab !== "files" || editorPath === null || isImagePath(editorPath)) {
      props.onEditorContext(EMPTY_EDITOR_CONTEXT);
    }
  }, [props.tab, editorPath, props.onEditorContext]);

  /** Side panel open: default to half the window, same as the left work area (user can still drag resizer).
   *  通知中心例外：它是一列定宽卡片（IDEA 的 Notifications 也是窄窗），半窗宽会把每张卡片拉成一行字。*/
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 通知中心与产物页都是一列定宽卡片（IDEA 的 Notifications 也是窄窗），
    // 半窗宽会把每张卡片拉成一行字。
    if (props.tab === "notifications" || props.tab === "artifacts") {
      dragWidth.current = null;
      /** 定宽一列卡片，但绝不超过 body 的可用宽度：窗口窄到放不下 396 时，
       *  宁可让面板缩成一列满宽，也不能让它右缘越过可视区 —— 越界的那一刻
       *  右侧 14px 内边距被裁，⋮ 贴边、卡片也少一条圆角。 */
      const apply = () => {
        // 用户手动拖过宽度就不再跟着窗口抢，只在他没动过时自适配。
        if (dragWidth.current !== null) return;
        const avail = el.parentElement?.clientWidth ?? window.innerWidth;
        el.style.minWidth = "0px";
        // 定宽之余给聊天列留一条活路：窗口窄时宁可面板先缩，
        // 也不能把主区压到装不下一行字、内容被 clip 掉。
        if (avail > 0) {
          const fit = Math.max(CHAT_MIN_WIDTH_PX, avail - CHAT_MIN_WIDTH_PX);
          el.style.width = `${Math.min(NOTIFICATIONS_WIDTH_PX, fit)}px`;
        }
      };
      apply();
      window.addEventListener("resize", apply);
      return () => window.removeEventListener("resize", apply);
    }
    // 其它页签恢复 CSS 的 min-width（通知页把它让掉了），再按半窗宽铺开。
    el.style.minWidth = "";
    const target = defaultOpenPanelWidthPx(window.innerWidth);
    const current = el.getBoundingClientRect().width;
    if (current < target - 12) {
      el.style.width = `${Math.max(MIN_WIDTH_PX, target)}px`;
    }
  }, [props.tab]);

  useArtifactBackfill(props.tab === "artifacts", props.runs);

  // 产物面板默认跟时间线走：读者滞到哪一轮，右栏就列哪一轮的产物。宿主传的 currentRun
  // 只说「入口点开时该看哪一轮」（比如从侧栏某轮分组头进来），而滚动是持续的意图，
  // 所以跟随值优先，找不到那条轮次时才回退给宿主。
  const [followRunId, setFollowRunId] = useState<string | null>(null);
  useEffect(() => subscribeActiveTurn(setFollowRunId), []);
  const followRun = useMemo(
    () => (followRunId === null ? null : (props.runs ?? []).find((r) => r.runId === followRunId) ?? null),
    [followRunId, props.runs],
  );
  const currentRun = followRun ?? props.currentRun ?? null;

  return (
    <div className={`nd-panel${panelMaximized ? " is-maximized" : ""}`} ref={ref}>
      <div className="nd-panel-resizer" onPointerDown={onPointerDown} role="separator" aria-orientation="vertical" />
      {props.tab === "notifications" && <NotificationCenter />}
      {props.tab === "artifacts" && (
        <SessionArtifactsPanel
          runs={props.runs ?? []}
          currentRun={currentRun}
          mediaSrc={props.mediaSrc}
          onPreviewArtifact={props.onPreviewArtifact}
          onOpenFile={props.onOpenFile}
          onOpenPlan={props.onOpenPlan}
          onRevealPath={props.onRevealPath}
          onOpenInBrowser={props.onOpenInBrowser}
          onOpenDiffFile={props.onOpenDiffFile}
          onFileInfo={props.onFileInfo}
          onResolvePath={props.onResolvePath}
          onSaveImage={props.onSaveImage}
          onNotify={props.onNotify}
          onLocateRun={props.onLocateRun}
          onOpenSubagent={props.onOpenSubagent}
          onClose={props.onClose}
        />
      )}
      {props.tab === "changes" && (
        <ChangesTab
          docs={props.docs}
          activeDocId={props.activeDocId}
          onActivate={props.onActivateDoc}
          onClose={props.onCloseDoc}
          onOpenFile={props.onOpenFile}
          theme={props.theme}
        />
      )}
      {props.tab === "files" && (
        <div className={`nd-files-split${treePaneHidden ? " nd-tree-hidden" : ""}`}>
          <aside
            className="nd-files-tree-pane"
            style={treeWidth !== null ? { width: treeWidth } : undefined}
            ref={paneRef}
            aria-label={t("panel.tree")}
          >
            <TreeTab
              workspaceKey={props.workspaceKey}
              activePath={activePath}
              revealDir={revealDir}
              onFocusDir={setTreeFocusDir}
              onOpenFile={props.onOpenFile}
              onAttach={props.onAttach}
              onError={props.onError}
              onNotify={props.onNotify}
              onOpenCommit={() => props.onDrawerTab("commit")}
              onHide={() => changeTreePane(false)}
            />
          </aside>
          <div
            className="nd-files-splitter"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(e) => {
              splitDrag.current = true;
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
            }}
          />
          <div className="nd-files-editor-pane">
            <PanelPathBreadcrumb
              workspaceKey={props.workspaceKey}
              relPath={filesBreadcrumb.rel}
              endsWithFile={filesBreadcrumb.endsWithFile}
              canBack={filesNav.canBack}
              canForward={filesNav.canForward}
              onBack={filesNav.back}
              onForward={filesNav.forward}
              onNavigate={filesNav.navigate}
            />
            <FilesTab
              docs={editorDocs}
              activeDocId={filesActiveDocId}
              workspacePath={props.workspaceKey}
              theme={props.theme}
              tabCompletion={props.tabCompletion}
              onEditorContext={props.onEditorContext}
              onActivate={props.onActivateDoc}
              onClose={props.onCloseDoc}
              onError={props.onError}
              onDecidePlan={props.onDecidePlan}
              onUpdatePlanDocDraft={props.onUpdatePlanDocDraft}
              onSetPlanDocEditing={props.onSetPlanDocEditing}
              onOpenFile={props.onOpenFile}
              onSubmitPrompt={props.onSubmitPrompt}
              treeHidden={treePaneHidden}
              onToggleTree={() => changeTreePane(treePaneHidden)}
              panelMaximized={panelMaximized}
              onToggleMaximize={() => setPanelMaximized((v) => !v)}
              autoRefreshKey={currentRun ? `${currentRun.runId}:${currentRun.status}` : null}
              onOpenChanges={() => {
                const list = props.runs ?? [];
                for (let i = list.length - 1; i >= 0; i--) {
                  const r = list[i]!;
                  const ch = r.changes ?? rollupRunChanges(r.items);
                  if (ch && ch.files.length > 0) {
                    const paths = reviewPathsFromFiles(ch.files);
                    if (paths.length > 0 && props.onOpenRunReview) {
                      props.onOpenRunReview(r.runId, ch.checkpointId ?? "", paths, "dialog");
                      return;
                    }
                  }
                }
                if (activePath && props.onOpenDiffFile) {
                  props.onOpenDiffFile(activePath);
                  return;
                }
                props.onDrawerTab("commit");
              }}
            />
          </div>
        </div>
      )}
      {terminalMounted ? (
        <div
          className={`nd-panel-terminal-slot${props.tab === "terminal" ? "" : " nd-panel-terminal-slot--hidden"}`}
          aria-hidden={props.tab !== "terminal"}
        >
          <PanelTerminalPanel
            theme={props.theme}
            workspaceKey={props.workspaceKey}
            panelVisible={props.tab === "terminal"}
          />
        </div>
      ) : null}
      {props.tab === "tree" && (
        <div className="nd-tree-tab">
          <PanelPathBreadcrumb
            workspaceKey={props.workspaceKey}
            relPath={treeBreadcrumb.rel}
            endsWithFile={treeBreadcrumb.endsWithFile}
            canBack={treeNav.canBack}
            canForward={treeNav.canForward}
            onBack={treeNav.back}
            onForward={treeNav.forward}
            onNavigate={treeNav.navigate}
          />
          <TreeTab
            workspaceKey={props.workspaceKey}
            activePath={filesBrowseDir !== null ? null : activePath}
            revealDir={revealDir}
            onFocusDir={(dir) => {
              setTreeFocusDir(dir);
              setFilesBrowseDir(dir);
            }}
            onOpenFile={props.onOpenFile}
            onAttach={props.onAttach}
            onError={props.onError}
            onNotify={props.onNotify}
            onOpenCommit={() => props.onDrawerTab("commit")}
            onHide={props.onClose}
          />
        </div>
      )}
    </div>
  );
}
