// Run review (「审查变更」) aligned with the workbench multi-diff editor: a file
// list on the left, one collapsible section per changed file on the right, each
// section a real Monaco diff (word-level highlights, collapsed unchanged
// regions, overview ruler), plus the toolbar actions VS Code exposes there.
//
// The chat-side card (`StreamRunChanges`) stays a summary: VS Code has no
// in-conversation diff either.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { RunReviewFilePayload } from "../../shared/desktop-messages";
import { useT } from "../i18n";
import { ReviewDiffPane, type ReviewDiffHandle } from "./ReviewDiffPane";

interface Props {
  files: RunReviewFilePayload[];
  theme: "light" | "dark";
  onOpenFile?(path: string): void;
  /**
   * 只有一个文件时用：左侧文件列、文件计数、上一/下一个都失去意义，
   * 标题已经写着文件名，只留折叠与并排切换。
   */
  singleFile?: boolean;
}

type ReviewStatus = "A" | "M" | "D";

/** Payload carries counts, not git status: derive the one-letter badge from them. */
function statusOf(file: RunReviewFilePayload): ReviewStatus {
  if (file.missing || (file.modified === "" && file.removedLines > 0)) return "D";
  if (file.original === "") return "A";
  return "M";
}

function splitPath(path: string): { name: string; dir: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { name: path, dir: "" } : { name: path.slice(i + 1), dir: path.slice(0, i) };
}

/** Height that fits the change, clamped: small diffs stay compact, big ones scroll. */
function paneHeight(file: RunReviewFilePayload): number {
  const changed = Math.min(40, Math.max(1, file.addedLines + file.removedLines));
  const rows = changed + 12;
  return Math.round(Math.max(150, Math.min(560, rows * 19 + 16)));
}

/**
 * Sections mount their Monaco instance when they scroll near the viewport and
 * keep it afterwards — a 20-file run still paints instantly, and every pane the
 * user actually looked at stays live.
 */
function LazyPane({ height, children }: { height?: number; children: ReactNode }) {
  const slot = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const el = slot.current;
    if (!el || mounted) return;
    if (typeof IntersectionObserver === "undefined") {
      setMounted(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setMounted(true);
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [mounted]);

  return (
    <div
      className={`nd-review-pane-slot${height === undefined ? " is-fill" : ""}`}
      style={height === undefined ? undefined : { height }}
      ref={slot}
    >
      {mounted ? children : null}
    </div>
  );
}

export function RunReviewView({ files, theme, onOpenFile, singleFile = false }: Props) {
  const t = useT();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [sideBySide, setSideBySide] = useState(true);
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [activePath, setActivePath] = useState<string | null>(files[0]?.path ?? null);

  const scroller = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const handles = useRef(new Map<string, ReviewDiffHandle>());

  const active = useMemo(
    () => files.find((f) => f.path === activePath) ?? files[0] ?? null,
    [activePath, files],
  );

  /* Same intent as the workbench: side-by-side when the editor is wide enough,
     inline in a narrow panel. Runs once, and never overrules an explicit pick. */
  useEffect(() => {
    if (userPickedMode) return;
    const width = scroller.current?.clientWidth ?? 0;
    if (width > 0) setSideBySide(width >= 760);
  }, [userPickedMode]);

  const scrollTo = useCallback((path: string) => {
    setActivePath(path);
    const section = sectionRefs.current.get(path);
    section?.scrollIntoView({ block: "start" });
  }, []);

  const stepFile = useCallback(
    (dir: 1 | -1) => {
      if (files.length === 0) return;
      const index = files.findIndex((f) => f.path === (active?.path ?? ""));
      const next = files[(index + dir + files.length) % files.length];
      if (!next) return;
      scrollTo(next.path);
    },
    [active?.path, files, scrollTo],
  );

  /* Opening a file through the list or the keyboard should land on its first
     change, the way the multi-diff editor does when it activates a section. */
  useEffect(() => {
    if (!activePath || collapsed.has(activePath)) return;
    handles.current.get(activePath)?.revealFirstChange();
  }, [activePath, collapsed]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      stepFile(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "F7") {
      const path = active?.path;
      if (!path) return;
      const handle = handles.current.get(path);
      if (!handle) return;
      e.preventDefault();
      handle.goToChange(e.shiftKey ? -1 : 1);
    }
  };

  if (files.length === 0) {
    return <div className="nd-panel-empty">{t("panel.changesEmpty")}</div>;
  }

  const modeToggle = (
    <button
      type="button"
      className={`nd-review-tool${sideBySide ? " is-on" : ""}`}
      title={t("review.sideBySide")}
      aria-label={t("review.sideBySide")}
      aria-pressed={sideBySide}
      onClick={() => {
        setUserPickedMode(true);
        setSideBySide((v) => !v);
      }}
    >
      <Icon name="diff" size={14} className="nd-review-ic" />
    </button>
  );

  return (
    <div className={`nd-review-root${singleFile ? " is-single" : ""}`} onKeyDown={onKeyDown}>
      {singleFile ? null : (
        <div className="nd-review-toolbar">
          <span className="nd-review-count">{t("review.fileCount", { n: files.length })}</span>
          <span className="nd-review-toolbar-spacer" />
          <button
            type="button"
            className="nd-review-tool"
            title={t("review.prevFile")}
            aria-label={t("review.prevFile")}
            onClick={() => stepFile(-1)}
          >
            <Icon name="chevron" size={14} className="nd-review-ic nd-review-ic-prev" />
          </button>
          <button
            type="button"
            className="nd-review-tool"
            title={t("review.nextFile")}
            aria-label={t("review.nextFile")}
            onClick={() => stepFile(1)}
          >
            <Icon name="chevron" size={14} className="nd-review-ic nd-review-ic-next" />
          </button>
          {modeToggle}
        </div>
      )}
      <div className="nd-review-body">
        {singleFile ? null : (
          <nav className="nd-review-nav" aria-label={t("review.filesAria")}>
          {files.map((file) => {
            const { name, dir } = splitPath(file.path);
            const status = statusOf(file);
            return (
              <button
                key={file.path}
                type="button"
                className={`nd-review-nav-row${file.path === active?.path ? " is-active" : ""}`}
                aria-current={file.path === active?.path ? "true" : undefined}
                title={file.path}
                onClick={() => scrollTo(file.path)}
              >
                <span className={`nd-review-status nd-review-status-${status}`}>{status}</span>
                <span className="nd-review-nav-name">{name}</span>
                {dir ? <span className="nd-review-nav-dir">{dir}</span> : null}
                <span className="nd-review-stats">
                  {file.addedLines > 0 ? <span className="nd-review-add">+{file.addedLines}</span> : null}
                  {file.removedLines > 0 ? (
                    <span className="nd-review-del">−{file.removedLines}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
          </nav>
        )}
        <div className="nd-review-sections" ref={scroller}>
          {files.map((file) => {
            const { name, dir } = splitPath(file.path);
            const status = statusOf(file);
            const isCollapsed = collapsed.has(file.path);
            const isActive = file.path === active?.path;
            return (
              <section
                key={file.path}
                className={`nd-review-section${isActive ? " is-active" : ""}`}
                ref={(el) => {
                  if (el) sectionRefs.current.set(file.path, el);
                  else sectionRefs.current.delete(file.path);
                }}
                onFocusCapture={() => setActivePath(file.path)}
              >
                <header className="nd-review-section-head">
                  <button
                    type="button"
                    className="nd-review-twisty"
                    aria-expanded={!isCollapsed}
                    title={isCollapsed ? t("review.expand") : t("review.collapse")}
                    aria-label={isCollapsed ? t("review.expand") : t("review.collapse")}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(file.path)) next.delete(file.path);
                        else next.add(file.path);
                        return next;
                      })
                    }
                  >
                    <Icon
                      name="chevron"
                      size={14}
                      className={`nd-review-ic${isCollapsed ? "" : " nd-review-ic-down"}`}
                    />
                  </button>
                  <span className={`nd-review-status nd-review-status-${status}`}>{status}</span>
                  <button
                    type="button"
                    className="nd-review-section-name"
                    title={file.path}
                    onClick={() => onOpenFile?.(file.path)}
                  >
                    {name}
                    {dir ? <span className="nd-review-head-dir">{dir}</span> : null}
                  </button>
                  <span className="nd-review-stats">
                    {file.addedLines > 0 ? <span className="nd-review-add">+{file.addedLines}</span> : null}
                    {file.removedLines > 0 ? (
                      <span className="nd-review-del">−{file.removedLines}</span>
                    ) : null}
                  </span>
                  {singleFile ? modeToggle : null}
                </header>
                {isCollapsed ? null : file.missing ? (
                  <p className="nd-review-missing muted">{t("files.missing", { path: file.path })}</p>
                ) : (
                  <LazyPane height={singleFile ? undefined : paneHeight(file)}>
                    <ReviewDiffPane
                      path={file.path}
                      original={file.original}
                      modified={file.modified}
                      sideBySide={sideBySide}
                      height={singleFile ? undefined : paneHeight(file)}
                      theme={theme}
                      handleRef={(handle) => {
                        if (handle) handles.current.set(file.path, handle);
                        else handles.current.delete(file.path);
                      }}
                    />
                  </LazyPane>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
