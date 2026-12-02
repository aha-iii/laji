import { Fragment, useMemo, useState } from "react";

import { unifiedDiffForPath } from "@laji/client-core/shared/diff";
import { languageFromPath } from "@laji/ui/code-highlight";
import { DiffCodeLine, FileDiffPreview } from "@laji/ui/components/FileDiffPreview";
import { splitDiffHunks, type FileDiffDisplayLine } from "@laji/ui/file-change-preview";
import { useT } from "../i18n";

export interface InlineCheckpointDiffProps {
  path: string;
  original: string;
  modified: string;
  /** Tool unified diff — matches activity stream Write when disk already equals proposed. */
  unifiedPreview?: string;
  addedLines?: number;
  removedLines?: number;
  /** The path vanished from disk with no checkpoint base (created and deleted in one run). */
  missing?: boolean;
  /** 顶栏路径（Files / Changes 共用） */
  showHeader?: boolean;
  onOpenPath?(path: string): void;
}

/** Line range hidden between two hunks, numbered on the new side. */
interface ReviewGap {
  startLine: number;
  count: number;
}

/** `@@ -a,b +c,d @@` headers, in file order — the same order `splitDiffHunks` keeps. */
function parseHunkSpans(text: string): { newStart: number; newCount: number }[] {
  const spans: { newStart: number; newCount: number }[] = [];
  const re = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
  for (const line of text.split("\n")) {
    const m = re.exec(line);
    if (m) spans.push({ newStart: Number(m[1]), newCount: m[2] === undefined ? 1 : Number(m[2]) });
  }
  return spans;
}

/** Context rows for a hidden range, taken from the new side of the file. */
function gapLines(source: readonly string[], gap: ReviewGap): FileDiffDisplayLine[] {
  const out: FileDiffDisplayLine[] = [];
  for (let i = 0; i < gap.count; i++) {
    out.push({ kind: "context", text: source[gap.startLine - 1 + i] ?? "", lineNo: gap.startLine + i });
  }
  return out;
}

/**
 * 与 Changes 审查相同的内联 diff（FileDiffPreview + activity-stream 样式）。
 *
 * 一个文件一个滚动容器：所有 hunk 串在同一个 pane 里，之间只留一条「⋯ N 行未修改」分隔条
 * （GitHub / git 的读法），而不是每个 hunk 各占一张会自己滚动的卡片。
 */
export function InlineCheckpointDiff({
  path,
  original,
  modified,
  unifiedPreview,
  addedLines,
  removedLines,
  missing = false,
  showHeader = true,
  onOpenPath,
}: InlineCheckpointDiffProps) {
  const t = useT();
  const lang = useMemo(() => languageFromPath(path), [path]);

  const diffText = useMemo(() => {
    if (missing) return "";
    if (unifiedPreview?.trim()) return unifiedPreview;
    // 3 = git 默认上下文；再多的话每段又会冒出「展开上下文」的折叠行。
    const text = unifiedDiffForPath(path, original, modified, 3);
    return text.trim() ? text : "";
  }, [missing, modified, original, path, unifiedPreview]);

  const hunks = useMemo(() => (diffText === "" ? [] : splitDiffHunks(diffText)), [diffText]);

  const gaps = useMemo(() => {
    const spans = parseHunkSpans(diffText);
    const out = new Map<number, ReviewGap>();
    for (let i = 1; i < hunks.length; i++) {
      const prev = spans[i - 1];
      const next = spans[i];
      if (!prev || !next) continue;
      const count = next.newStart - (prev.newStart + prev.newCount);
      if (count > 0) out.set(i, { startLine: prev.newStart + prev.newCount, count });
    }
    return out;
  }, [diffText, hunks.length]);

  const [openGaps, setOpenGaps] = useState<ReadonlySet<number>>(() => new Set());
  const contextSource = useMemo(
    () => (modified !== "" ? modified : original).split("\n"),
    [modified, original],
  );

  const displayPath = path || "diff";

  return (
    <section className="nd-run-review-file nd-inline-checkpoint-diff">
      {showHeader ? (
        <header className="nd-run-review-head">
          {onOpenPath ? (
            <button type="button" className="nd-run-review-path" title={displayPath} onClick={() => onOpenPath(displayPath)}>
              {displayPath}
            </button>
          ) : (
            <span className="nd-run-review-path nd-run-review-path-static" title={displayPath}>
              {displayPath}
            </span>
          )}
          {(addedLines !== undefined && addedLines > 0) || (removedLines !== undefined && removedLines > 0) ? (
            <span className="nd-run-review-stats">
              {addedLines !== undefined && addedLines > 0 ? (
                <span className="file-diff-stat-add">+{addedLines}</span>
              ) : null}
              {removedLines !== undefined && removedLines > 0 ? (
                <span className="file-diff-stat-del">−{removedLines}</span>
              ) : null}
            </span>
          ) : null}
        </header>
      ) : null}
      <div className="nd-run-review-diff activity-stream">
        {missing ? (
          <p className="nd-run-review-empty muted">{t("files.missing", { path: displayPath })}</p>
        ) : hunks.length === 0 ? (
          <p className="nd-run-review-empty muted">{t("files.noDiffLines")}</p>
        ) : (
          <div className="write-diff-pane">
            {hunks.map((hunk, i) => {
              const gap = i > 0 ? gaps.get(i) : undefined;
              const open = gap !== undefined && openGaps.has(i);
              return (
                <Fragment key={`${displayPath}-${i}`}>
                  {gap && !open ? (
                    <button
                      type="button"
                      className="nd-review-gap"
                      title={t("files.hiddenLines", { n: gap.count })}
                      onClick={() => setOpenGaps((prev) => new Set(prev).add(i))}
                    >
                      {t("files.hiddenLines", { n: gap.count })}
                    </button>
                  ) : null}
                  {gap && open
                    ? gapLines(contextSource, gap).map((line, k) => (
                        <DiffCodeLine
                          key={`gap-${i}-${k}`}
                          line={line}
                          lang={lang}
                          keyId={`gap-${i}-${k}`}
                        />
                      ))
                    : null}
                  <FileDiffPreview path={displayPath} hunk={hunk} />
                </Fragment>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
