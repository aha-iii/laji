// "Files" tab of the right panel: document tabs plus the Monaco viewer. A file
// document loads its content from the main process (path containment enforced
// there); a diff document carries both sides already.

import { useEffect, useCallback, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { Markdown } from "@nerve-ext/webview/components/Markdown";

import type { EditorContext } from "@laji/client-core/shared/model";
import type { FileContent } from "../../shared/desktop-messages";
import { HTML_FILE_PREVIEW_CONTENT, isHtmlFilePath, prototypePreviewUrl } from "../../shared/prototype-preview-path";
import { isImagePath } from "@laji/client-core/shared/prompt";
import { FILE_READ_LIMIT_LABEL } from "../constants";
import { invoke } from "../bridge";
import { loadAttachmentPreview } from "../attachment-preview";
import { useT } from "../i18n";
import type { PlanChoice } from "@laji/client-core/shared/messages";

import type { OpenDoc } from "../state/desktop";
import { ArtifactMarkdownPreview } from "./ArtifactMarkdownPreview";
import { DiffViewer, FileEditor } from "./FileViewer";
import { RunReviewView } from "./RunReviewView";
import { PlanDocView } from "./PlanDocView";
import { FileTypeIcon } from "./FileTypeIcon";

/** 打开即渲染预览的文档类型（源码仍可通过顶部按钮切回去）。 */
const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;

interface Props {
  docs: OpenDoc[];
  activeDocId: string | null;
  /** 工作区根：图片路径是工作区相对的，预览要按同一个根读取与缓存。 */
  workspacePath: string;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onActivate(id: string): void;
  onClose(id: string): void;
  onError(message: string): void;
  onDecidePlan?(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onUpdatePlanDocDraft?(id: string, draftMarkdown: string): void;
  onSetPlanDocEditing?(id: string, editing: boolean): void;
  onOpenFile?(path: string): void;
  onSubmitPrompt?(prompt: string): void;
  treeHidden?: boolean;
  onToggleTree?(): void;
  onOpenChanges?(): void;
  panelMaximized?: boolean;
  onToggleMaximize?(): void;
  autoRefreshKey?: string | number | null;
}

export function FilesTab({
  docs,
  activeDocId,
  workspacePath,
  theme,
  tabCompletion,
  onEditorContext,
  onActivate,
  onClose,
  onError,
  onDecidePlan,
  onUpdatePlanDocDraft,
  onSetPlanDocEditing,
  onOpenFile,
  onSubmitPrompt,
  treeHidden = false,
  onToggleTree,
  onOpenChanges,
  panelMaximized = false,
  onToggleMaximize,
  autoRefreshKey = null,
}: Props) {
  const t = useT();
  const active = docs.find((d) => d.id === activeDocId) ?? null;
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(() => new Set());
  const [tabsMenuOpen, setTabsMenuOpen] = useState(false);
  const [tabsOverflowing, setTabsOverflowing] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const tabsStripRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const strip = tabsStripRef.current;
    if (!strip) {
      setTabsOverflowing(false);
      return;
    }
    const check = () => {
      setTabsOverflowing(strip.scrollWidth > strip.clientWidth + 2);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [docs]);

  useEffect(() => {
    if (!active) return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const el = strip.querySelector(".nd-doc-tab.active");
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active?.id, docs.length]);

  useEffect(() => {
    if (!tabsMenuOpen) return;
    const close = () => setTabsMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [tabsMenuOpen]);

  const setPathDirty = useCallback((path: string, dirty: boolean) => {
    setDirtyPaths((prev) => {
      const has = prev.has(path);
      if (dirty === has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  return (
    <div className="nd-panel-body">
      {(docs.length > 0 || onToggleTree || onOpenChanges) && (
        <div className="nd-doc-tabs-bar">
          <div
            ref={tabsStripRef}
            className="nd-doc-tabs"
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.currentTarget.scrollLeft += e.deltaY;
              }
            }}
          >
            {docs.map((doc) => (
              <button
                key={doc.id}
                className={`nd-doc-tab${doc.kind === "plan" ? " nd-doc-tab-plan" : ""}${doc.id === active?.id ? " active" : ""}`}
                onClick={() => onActivate(doc.id)}
                title={docTitle(doc)}
              >
                {doc.kind === "file" ? (
                  <FileTypeIcon path={doc.path} size={12} />
                ) : (
                  <Icon name={doc.kind === "diff" ? "diff" : "layers"} size={11} />
                )}
                {doc.kind === "file" && dirtyPaths.has(doc.path) ? <span className="nd-doc-dirty" aria-hidden /> : null}
                <span>{docLabel(doc)}</span>
                <span
                  className="icon-btn"
                  role="button"
                  tabIndex={0}
                  title={t("editor.closeTab")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(doc.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.stopPropagation();
                      onClose(doc.id);
                    }
                  }}
                >
                  <Icon name="x" size={10} />
                </span>
              </button>
            ))}
          </div>
          {(tabsOverflowing || onOpenChanges || onToggleTree || onToggleMaximize) ? (
            <div className="nd-doc-tab-actions">
              {tabsOverflowing ? (
                <div className="nd-doc-tabs-menu-wrap" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`nd-doc-tab-action${tabsMenuOpen ? " is-on" : ""}`}
                    title={`查看全部已打开文件 (${docs.length})`}
                    aria-label={`查看全部已打开文件 (${docs.length})`}
                    aria-expanded={tabsMenuOpen}
                    onClick={() => setTabsMenuOpen((v) => !v)}
                  >
                    <Icon name="chevron" size={11} />
                  </button>
                  {tabsMenuOpen ? (
                    <div className="nd-doc-tabs-popover" role="menu" aria-label="已打开的文件">
                      {docs.map((doc) => (
                        <div
                          key={doc.id}
                          className={`nd-doc-tabs-popover-item${doc.id === active?.id ? " active" : ""}`}
                          role="menuitem"
                          onClick={() => {
                            onActivate(doc.id);
                            setTabsMenuOpen(false);
                          }}
                        >
                          {doc.kind === "file" ? (
                            <FileTypeIcon path={doc.path} size={12} />
                          ) : (
                            <Icon name={doc.kind === "diff" ? "diff" : "layers"} size={11} />
                          )}
                          <span className="nd-doc-tabs-popover-name" title={docTitle(doc)}>
                            {docLabel(doc)}
                          </span>
                          <button
                            type="button"
                            className="nd-doc-tabs-popover-close"
                            title={t("editor.closeTab")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onClose(doc.id);
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {onToggleMaximize ? (
                <button
                  type="button"
                  className={`nd-doc-tab-action${panelMaximized ? " is-on" : ""}`}
                  title={panelMaximized ? "还原面板 (⌘M)" : "放大面板 (⌘M)"}
                  aria-label={panelMaximized ? "还原面板" : "放大面板"}
                  onClick={onToggleMaximize}
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
                    {panelMaximized ? (
                      <path
                        d="M5.5 2.5v3h-3M10.5 2.5v3h3M10.5 13.5v-3h3M5.5 13.5v-3h-3"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ) : (
                      <path
                        d="M6 2.5H2.5V6M10 2.5h3.5V6M10 13.5h3.5V10M6 13.5H2.5V10"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                  </svg>
                </button>
              ) : null}
              {active?.kind === "file" ? (
                <button
                  type="button"
                  className="nd-doc-tab-action"
                  title="刷新当前文件"
                  aria-label="刷新当前文件"
                  onClick={() => setRefreshSeq((n) => n + 1)}
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
                    <path
                      d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              ) : null}
              {onOpenChanges ? (
                <button
                  type="button"
                  className="nd-doc-tab-action"
                  title="查看变更"
                  aria-label="查看变更"
                  onClick={onOpenChanges}
                >
                  <Icon name="diff" size={13} />
                </button>
              ) : null}
              {onToggleTree ? (
                <button
                  type="button"
                  className={`nd-doc-tab-action${!treeHidden ? " is-on" : ""}`}
                  title={treeHidden ? "显示目录" : "收起目录"}
                  aria-label={treeHidden ? "显示目录" : "收起目录"}
                  onClick={onToggleTree}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
                    <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
                    <line x1="6" y1="2.5" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.3" />
                  </svg>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {active === null ? (
        <div className="nd-panel-empty">{t("editor.empty")}</div>
      ) : active.kind === "plan" ? (
        <PlanDocView
          doc={active}
          onDraftChange={(draft) => onUpdatePlanDocDraft?.(active.id, draft)}
          onSetEditing={(editing) => onSetPlanDocEditing?.(active.id, editing)}
          onDecide={onDecidePlan ?? (() => undefined)}
          onOpenFile={onOpenFile}
        />
      ) : active.kind === "runReview" ? (
        <RunReviewView files={active.files} theme={theme} onOpenFile={onOpenFile} />
      ) : active.kind === "diff" ? (
        <DiffViewer path={active.path} original={active.original} modified={active.modified} theme={theme} />
      ) : isImagePath(active.path) ? (
        <ImageFileDocument path={active.path} workspacePath={workspacePath} onError={onError} />
      ) : (
        <TextFileDocument
          path={active.path}
          workspacePath={workspacePath}
          line={active.line}
          endLine={active.endLine}
          revealSeq={active.revealSeq}
          refreshSeq={refreshSeq}
          autoRefreshKey={autoRefreshKey}
          theme={theme}
          tabCompletion={tabCompletion}
          onEditorContext={onEditorContext}
          onDirtyChange={setPathDirty}
          onError={onError}
          onOpenFile={onOpenFile}
          onSubmitPrompt={onSubmitPrompt}
        />
      )}
    </div>
  );
}

function TextFileDocument({
  path,
  workspacePath,
  line,
  endLine,
  revealSeq,
  refreshSeq = 0,
  autoRefreshKey = null,
  theme,
  tabCompletion,
  onEditorContext,
  onDirtyChange,
  onError,
  onOpenFile,
  onSubmitPrompt,
}: {
  path: string;
  workspacePath: string;
  line?: number;
  endLine?: number;
  revealSeq?: number;
  refreshSeq?: number;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onDirtyChange(path: string, dirty: boolean): void;
  onError(message: string): void;
  onOpenFile?(path: string): void;
  onSubmitPrompt?(prompt: string): void;
  treeHidden?: boolean;
  onToggleTree?(): void;
  onOpenChanges?(): void;
  panelMaximized?: boolean;
  onToggleMaximize?(): void;
  autoRefreshKey?: string | number | null;
}) {
  const t = useT();
  const [content, setContent] = useState<FileContent | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [currentValue, setCurrentValue] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const savedContentRef = useRef("");
  const [view, setView] = useState<"preview" | "source">(() => line ? "source" : "preview");

  useEffect(() => {
    setView(line ? "source" : "preview");
  }, [path, line, endLine, revealSeq]);

  const prevPathRef = useRef<string>(path);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  useEffect(() => {
    let cancelled = false;
    const pathChanged = prevPathRef.current !== path;
    prevPathRef.current = path;
    if (pathChanged) {
      setContent(null);
      setFailed(null);
      setDirty(false);
      onDirtyChange(path, false);
    }
    const loadFile = (force: boolean) => {
      invoke("files:read", { path }).then(
        (c) => {
          if (cancelled) return;
          const file = c as FileContent;
          if (!force && dirtyRef.current) return;
          if (!pathChanged && !force && file.content === savedContentRef.current) return;
          setContent(file);
          savedContentRef.current = file.content;
          setCurrentValue(file.content);
          setDirty(false);
          onDirtyChange(path, false);
        },
        (e: unknown) => {
          if (cancelled) return;
          const detail = e instanceof Error ? e.message : String(e);
          setFailed(detail);
          if (!/ENOENT|no such file/i.test(detail)) {
            onError(t("editor.loadError", { path, detail }));
          }
        },
      );
    };
    loadFile(true);
    const onFocus = () => loadFile(false);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [path, refreshSeq, onError, onDirtyChange, t]);

  useEffect(() => {
    if (!autoRefreshKey || dirtyRef.current) return;
    let cancelled = false;
    invoke("files:read", { path }).then(
      (c) => {
        if (cancelled || dirtyRef.current) return;
        const file = c as FileContent;
        if (file.content === savedContentRef.current) return;
        setContent(file);
        savedContentRef.current = file.content;
        setCurrentValue(file.content);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [autoRefreshKey, path]);

  const markDirty = useCallback(
    (next: string) => {
      setCurrentValue(next);
      const isDirty = next !== savedContentRef.current;
      setDirty(isDirty);
      onDirtyChange(path, isDirty);
    },
    [path, onDirtyChange],
  );

  const save = useCallback(async () => {
    if (!dirty || saving || content?.truncated) return;
    setSaving(true);
    try {
      await invoke("files:write", { path, content: currentValue });
      savedContentRef.current = currentValue;
      setDirty(false);
      onDirtyChange(path, false);
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : String(e);
      onError(t("editor.saveFailed", { path, detail }));
    } finally {
      setSaving(false);
    }
  }, [content?.truncated, currentValue, dirty, onDirtyChange, onError, path, saving, t]);

  if (failed !== null) return <div className="nd-panel-empty">{t("editor.loadError", { path, detail: failed })}</div>;
  if (content === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;
  if (content.binary) return <BinaryFileFallback />;

  const editable = !content.truncated;
  const html = isHtmlFilePath(path);
  // A saved HTML preview can load the full file even when the editor read was truncated.
  const previewable = html || (MARKDOWN_PATH.test(path) && editable);
  const previewing = previewable && view === "preview";

  return (
    <>
      {content.truncated && !previewing ? <FileTruncatedBanner /> : null}
      {previewable ? (
        <div className="nd-doc-toolbar">
          <span className="nd-doc-mode">
            {previewing ? t("editor.preview") : t("editor.source")}
            {dirty ? <span className="nd-doc-dirty" aria-hidden /> : null}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="nd-doc-mode-btn"
            title={previewing ? t("editor.showSource") : t("editor.showPreview")}
            onClick={() => setView(previewing ? "source" : "preview")}
          >
            <Icon name={previewing ? "code" : "eye"} size={12} />
            {previewing ? t("editor.source") : t("editor.preview")}
          </button>
        </div>
      ) : null}
      {previewing && html ? (
        <HtmlFilePreview
          key={`${workspacePath}\0${content.path}\0${dirty}`}
          workspacePath={workspacePath}
          path={content.path}
          draft={dirty ? currentValue : undefined}
        />
      ) : previewing ? (
        <ArtifactMarkdownPreview
          path={path}
          markdown={currentValue}
          onOpenFile={onOpenFile}
          onSubmitPrompt={onSubmitPrompt}
        />
      ) : (
        <FileEditor
          key={path}
          path={path}
          content={currentValue}
          theme={theme}
          line={line}
          endLine={endLine}
          revealSeq={revealSeq}
          tabCompletion={tabCompletion}
          editable={editable}
          onChange={markDirty}
          onSave={() => void save()}
          onEditorContext={onEditorContext}
        />
      )}
    </>
  );
}

function HtmlFilePreview({ workspacePath, path, draft }: { workspacePath: string; path: string; draft?: string }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>();
  const sentDraft = useRef(false);
  const view = draft === undefined ? "file" : "draft";

  useEffect(() => {
    let active = true;
    void prototypePreviewUrl(workspacePath, path, view).then(async (url) => {
      const response = await fetch(url, { method: "HEAD" });
      return response.ok ? url : null;
    }).catch(() => null).then((url) => {
      if (active) setUrl(url);
    });
    return () => { active = false; };
  }, [workspacePath, path, view]);

  if (url === undefined) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;
  if (url === null) return <div className="nd-panel-empty">{t("editor.htmlUnavailable")}</div>;
  return (
    <iframe
      className="nd-html-preview"
      title={path}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      onLoad={(event) => {
        if (draft === undefined || sentDraft.current) return;
        sentDraft.current = true;
        event.currentTarget.contentWindow?.postMessage({ type: HTML_FILE_PREVIEW_CONTENT, html: draft }, "*");
      }}
    />
  );
}

/** `"fit"` = 适应窗口（宽度由容器决定），数字 = 相对原始像素的缩放倍数。 */
type ImageZoom = "fit" | number;

const IMAGE_ZOOM_MIN = 0.1;
const IMAGE_ZOOM_MAX = 8;
const IMAGE_ZOOM_STEP = 1.25;

function clampImageZoom(zoom: number): number {
  return Math.min(IMAGE_ZOOM_MAX, Math.max(IMAGE_ZOOM_MIN, zoom));
}

function ImageFileDocument({ path, workspacePath, onError }: { path: string; workspacePath: string; onError(message: string): void }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  /** naturalWidth，放大时需要按原始像素算宽度。 */
  const [natural, setNatural] = useState(0);
  /** 当前实际显示比例：fit 时图片宽度由容器决定，只能量出来。 */
  const [shown, setShown] = useState(1);
  const [panning, setPanning] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const panRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setFailed(null);
    setZoom("fit");
    setNatural(0);
    setShown(1);
    void loadAttachmentPreview(workspacePath, path).then(
      (previewUrl) => {
        if (cancelled) return;
        if (!previewUrl) {
          setFailed(t("editor.imageUnavailable"));
          return;
        }
        setUrl(previewUrl);
      },
      (e: unknown) => {
        if (cancelled) return;
        const detail = e instanceof Error ? e.message : String(e);
        setFailed(detail);
        if (!/ENOENT|no such file/i.test(detail)) {
          onError(t("editor.loadError", { path, detail }));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path, workspacePath, onError, t]);

  const measure = useCallback(() => {
    const img = imgRef.current;
    if (!img || img.naturalWidth === 0) return;
    setShown(img.getBoundingClientRect().width / img.naturalWidth);
  }, []);

  // fit 时容器大小一变（面板拖宽、文档区换尺寸），百分比要跟着量。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, url, zoom]);

  /** 缩放到指定比例（以容器内 `anchor` 点为不动点），或回到适应窗口。 */
  const zoomTo = useCallback((next: ImageZoom, anchor?: { x: number; y: number }) => {
    const el = scrollRef.current;
    const img = imgRef.current;
    if (next === "fit") {
      setZoom("fit");
      if (el) {
        el.scrollLeft = 0;
        el.scrollTop = 0;
      }
      return;
    }
    if (!el || !img || img.naturalWidth === 0) {
      setZoom(next);
      return;
    }
    const box = el.getBoundingClientRect();
    const ax = anchor?.x ?? box.width / 2;
    const ay = anchor?.y ?? box.height / 2;
    const ratio = (img.naturalWidth * next) / img.getBoundingClientRect().width;
    setZoom(next);
    // 等 React 提交新宽度后再挪滚动位置，锚点才不会漂。
    requestAnimationFrame(() => {
      el.scrollLeft = (el.scrollLeft + ax) * ratio - ax;
      el.scrollTop = (el.scrollTop + ay) * ratio - ay;
    });
  }, []);

  // 滚轮缩放（VS Code 图片预览的手感）。React 把 wheel 绑成 passive，
  // 这里必须自己挂一个非 passive 的监听才能 preventDefault。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || url === null) return;
    const onWheel = (e: WheelEvent) => {
      // Ctrl/Cmd + 滚轮是应用级页面缩放，不抢。
      if (e.ctrlKey || e.metaKey) return;
      const img = imgRef.current;
      if (!img || img.naturalWidth === 0) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0015);
      const next = clampImageZoom((img.getBoundingClientRect().width * factor) / img.naturalWidth);
      zoomTo(next, { x: e.clientX - box.left, y: e.clientY - box.top });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [url, zoomTo]);

  if (failed !== null) {
    return <div className="nd-panel-empty">{t("editor.imageUnavailable")}</div>;
  }
  if (url === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;

  const canZoom = natural > 0;
  const fitted = zoom === "fit";
  const pct = Math.round(shown * 100);

  return (
    <div className="nd-image-view">
      <div className="nd-image-toolbar">
        <button
          type="button"
          className="nd-image-zoom-btn"
          title={t("editor.imageZoomOut")}
          aria-label={t("editor.imageZoomOut")}
          disabled={!canZoom || shown <= IMAGE_ZOOM_MIN + 1e-6}
          onClick={() => zoomTo(clampImageZoom(shown / IMAGE_ZOOM_STEP))}
        >
          <Icon name="minus" size={14} />
        </button>
        <button
          type="button"
          className="nd-image-zoom-btn nd-image-zoom-pct"
          title={t("editor.imageActualSize")}
          onClick={() => zoomTo(1)}
        >
          {pct}%
        </button>
        <button
          type="button"
          className="nd-image-zoom-btn"
          title={t("editor.imageZoomIn")}
          aria-label={t("editor.imageZoomIn")}
          disabled={!canZoom || shown >= IMAGE_ZOOM_MAX - 1e-6}
          onClick={() => zoomTo(clampImageZoom(shown * IMAGE_ZOOM_STEP))}
        >
          <Icon name="plus" size={14} />
        </button>
        <button
          type="button"
          className="nd-image-zoom-btn nd-image-zoom-fit"
          title={t("editor.imageFit")}
          disabled={fitted}
          onClick={() => zoomTo("fit")}
        >
          {t("editor.imageFit")}
        </button>
      </div>
      <div
        ref={scrollRef}
        className={`nd-image-preview${panning ? " is-panning" : ""}`}
        onPointerDown={(e) => {
          const el = scrollRef.current;
          if (fitted || e.button !== 0 || !el) return;
          panRef.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
          el.setPointerCapture(e.pointerId);
          setPanning(true);
        }}
        onPointerMove={(e) => {
          const el = scrollRef.current;
          const pan = panRef.current;
          if (!el || pan === null) return;
          el.scrollLeft = pan.left - (e.clientX - pan.x);
          el.scrollTop = pan.top - (e.clientY - pan.y);
        }}
        onPointerUp={(e) => {
          const el = scrollRef.current;
          panRef.current = null;
          setPanning(false);
          if (el?.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={() => {
          panRef.current = null;
          setPanning(false);
        }}
      >
        <div className="nd-image-stage">
          <img
            ref={imgRef}
            src={url}
            alt={basename(path)}
            className={fitted ? "is-fit" : undefined}
            style={fitted || natural === 0 ? undefined : { width: Math.round(natural * zoom) }}
            onLoad={(e) => {
              setNatural(e.currentTarget.naturalWidth);
              measure();
            }}
            // 双击在「适应窗口」和 1:1 之间切换，和 VS Code 一致。
            onDoubleClick={() => zoomTo(zoom === "fit" ? 1 : "fit")}
          />
        </div>
      </div>
    </div>
  );
}

function BinaryFileFallback() {
  const t = useT();
  return <div className="nd-panel-empty">{t("editor.binary")}</div>;
}

/** Shown only when read_file hit the size cap; filename lives on the doc tab.
 *  Editing stays available via Ctrl+S — no toolbar buttons by user request. */
function FileTruncatedBanner() {
  const t = useT();
  return (
    <div className="nd-doc-toolbar">
      <span className="error-text">{t("editor.truncated", { limit: FILE_READ_LIMIT_LABEL })}</span>
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function docLabel(doc: OpenDoc): string {
  if (doc.kind === "diff" || doc.kind === "runReview") return doc.title;
  if (doc.kind === "plan") {
    const i = doc.virtualPath.lastIndexOf("/");
    return i < 0 ? doc.virtualPath : doc.virtualPath.slice(i + 1);
  }
  const i = doc.path.lastIndexOf("/");
  return i < 0 ? doc.path : doc.path.slice(i + 1);
}

function docTitle(doc: OpenDoc): string {
  if (doc.kind === "diff" || doc.kind === "runReview") return doc.title;
  if (doc.kind === "plan") return doc.virtualPath;
  return doc.path;
}
