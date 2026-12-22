import { memo, useEffect, useMemo, useState } from "react";

import { languageFromPath } from "../code-highlight";
import {
  buildWriteDiffViewModel,
  type DiffHunkBlock,
  type FileDiffDisplayLine,
  type WriteDiffExpandPhase,
  type WriteDiffSegment,
} from "../file-change-preview";
import { renderDiffLineHtml } from "../diff-line-render";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  path: string;
  hunk: DiffHunkBlock;
}

function gutterSign(kind: "add" | "del" | "context"): string {
  if (kind === "add") return "+";
  if (kind === "del") return "−";
  return " ";
}

export const DiffCodeLine = memo(function DiffCodeLine({
  line,
  lang,
  keyId,
}: {
  line: FileDiffDisplayLine;
  lang: string;
  keyId: string;
}) {
  const markup = useMemo(() => ({ __html: renderDiffLineHtml(line, lang) }), [line, lang]);
  return (
    <div
      key={keyId}
      className={`file-diff-line file-diff-${line.kind === "context" ? "context" : line.kind}`}
    >
      <span className="file-diff-gutter" aria-hidden />
      <span className="file-diff-sign" aria-hidden>
        {gutterSign(line.kind)}
      </span>
      <span className="file-diff-ln" aria-hidden>
        {line.lineNo ?? ""}
      </span>
      <code
        className={`file-diff-code hljs language-${lang}`}
        dangerouslySetInnerHTML={markup}
      />
    </div>
  );
});

/** Cursor-style gap row: peek line + centered ∨ (stronger on hover). */
function DiffGapExpandRow({
  seg,
  onRevealContext,
  ariaLabel,
}: {
  seg: Extract<WriteDiffSegment, { kind: "gap" }>;
  onRevealContext: () => void;
  ariaLabel: string;
}) {
  const peek = seg.peek;
  return (
    <button
      type="button"
      className="file-diff-gap-expand"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onRevealContext();
      }}
      aria-label={ariaLabel}
    >
      <span className="file-diff-gap-preview">
        <span className="file-diff-ln">{peek.lineNo ?? ""}</span>
        <code className="file-diff-code file-diff-gap-snippet">{peek.text}</code>
      </span>
      <span className="file-diff-gap-chev-wrap" aria-hidden>
        <Icon name="chevron" size={12} className="file-diff-gap-chev" />
      </span>
    </button>
  );
}

/**
 * Inline diff hunk: folded → click gap (∨) opens full context; footer 「查看更多」 drops line cap; pane scrolls.
 */
export const FileDiffPreview = memo(function FileDiffPreview({ path, hunk }: Props) {
  const { tn, t } = useI18n();
  const gapAria = (hidden: number) => tn("diff.unmodifiedLines", hidden);
  const [phase, setPhase] = useState<WriteDiffExpandPhase>("folded");
  const lang = languageFromPath(path);
  const view = useMemo(() => buildWriteDiffViewModel(hunk, phase), [hunk, phase]);

  useEffect(() => {
    setPhase("folded");
  }, [path, hunk.lines, hunk.linesBefore, hunk.linesAfter, hunk.leadingHiddenContext, hunk.trailingHiddenContext]);

  const revealContext = () => setPhase((p) => (p === "folded" ? "context" : p));
  const revealAll = () => setPhase("all");

  const hasLines = view.segments.some((s) => s.kind === "lines" && s.lines.length > 0);
  if (!hasLines && view.segments.every((s) => s.kind === "gap")) {
    return (
      <div className="file-diff-body file-diff-body-inline file-diff-preview write-inline-diff">
        {view.segments.map((seg, idx) =>
          seg.kind === "gap" ? (
            <DiffGapExpandRow
              key={`gap-${idx}`}
              seg={seg}
              onRevealContext={revealContext}
              ariaLabel={gapAria(seg.hiddenLines)}
            />
          ) : null,
        )}
      </div>
    );
  }
  if (!hasLines) return null;

  return (
    <div className="file-diff-body file-diff-body-inline file-diff-preview write-inline-diff">
      {view.segments.map((seg, idx) => {
        if (seg.kind === "gap") {
          return (
            <DiffGapExpandRow
              key={`gap-${idx}`}
              seg={seg}
              onRevealContext={revealContext}
              ariaLabel={gapAria(seg.hiddenLines)}
            />
          );
        }
        if (seg.kind === "more") {
          return (
            <button
              key={`more-${idx}`}
              type="button"
              className="file-diff-more-bar"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                revealAll();
              }}
              aria-label={tn("diff.showMore", seg.hiddenLines)}
            >
              {t("diff.viewMore")}
              <span className="file-diff-more-count">({tn("diff.showMore", seg.hiddenLines)})</span>
            </button>
          );
        }
        return seg.lines.map((line, i) => (
          <DiffCodeLine key={`${line.kind}-${idx}-${i}`} line={line} lang={lang} keyId={`${line.kind}-${idx}-${i}`} />
        ));
      })}
    </div>
  );
});
