import { useEffect, useRef, useState } from "react";

import type { HarnessStreamModel } from "../harness-stream-kind";
import { thoughtTailOneLine } from "../thought-tail-preview";
import { Icon } from "./Icon";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Markdown } from "./Markdown";

interface Props {
  words: number;
  text: string;
  live: boolean;
  durationMs?: number;
  tn: (key: string, n: number) => string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
}

/** Strip trailing blank lines so marked does not emit spacer `<p>` nodes in the thought body. */
function normalizeThoughtDisplayText(text: string): string {
  return text
    .trim()
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

/** Collapsible thought / reasoning block — default folded; live summary shows tail preview + Think 呼吸. */
export function ThoughtDetailsBlock({ words, text, live, durationMs, tn, t, onOpenFile }: Props) {
  const trimmed = normalizeThoughtDisplayText(text);
  const brief = words <= 12;
  const [open, setOpen] = useState(false);
  const summaryDown = useRef<{ x: number; y: number } | null>(null);
  /** True while a text drag started inside the thought body — keep summary from stealing it. */
  const bodySelecting = useRef(false);

  useEffect(() => {
    const endSelect = () => {
      bodySelecting.current = false;
    };
    window.addEventListener("pointerup", endSelect);
    window.addEventListener("pointercancel", endSelect);
    return () => {
      window.removeEventListener("pointerup", endSelect);
      window.removeEventListener("pointercancel", endSelect);
    };
  }, []);

  if (!trimmed && !live) return null;

  const summaryLabel =
    durationMs !== undefined && durationMs > 0 && !live
      ? tn("stream.thoughtFor", Math.max(1, Math.round(durationMs / 1000)))
      : brief && !live
        ? tn("stream.thoughtBriefly", words)
        : !live
          ? tn("stream.thoughtWords", words)
          : t("stream.thinkingLive");

  const tailLine = live ? thoughtTailOneLine(trimmed) : "";
  const previewEmpty = live && !tailLine;

  /**
   * Live 标签一律用裸「思考中」（不带省略号）：流式尾部预览紧跟其后（≈ 一个空格间距），
   * 省略号夹在标签与文字流之间是错的。预览尚未到达时也保持裸标签，避免「思考中…」
   * 与随后的 tail 文字拼成「思考中…xxx」。
   */
  const liveName = t("stream.thinkingLiveBare");

  const harnessModel: HarnessStreamModel = {
    cat: "think",
    tagLabel: "Think",
    name: live ? liveName : summaryLabel,
    /** 展开态不渲染 tail-slot：「思考中」经普通 name 分支贴在 Think · 后，永不落入正文区。 */
    summaryPreview: live && !open ? tailLine : undefined,
    meta: undefined,
    live,
    executing: false,
  };

  return (
    <details
      className={[
        "activity-stream-reasoning",
        "activity-stream-reasoning--tail-preview",
        live ? "live" : "",
        previewEmpty ? "think-preview-empty" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      open={open}
      onToggle={(e) => {
        const root = e.currentTarget;
        const sel = root.ownerDocument.getSelection();
        const anchor = sel?.anchorNode ?? null;
        const body = root.querySelector(".activity-stream-thought-body");
        const selectingBody =
          bodySelecting.current ||
          (!!sel && !sel.isCollapsed && !!anchor && !!body && body.contains(anchor));
        // A backward drag into the summary must not collapse the thought.
        if (selectingBody && root.open !== open) {
          root.open = open;
          return;
        }
        setOpen(root.open);
      }}
    >
      <summary
        onPointerDown={(e) => {
          if (bodySelecting.current) {
            e.preventDefault();
            return;
          }
          summaryDown.current = { x: e.clientX, y: e.clientY };
        }}
        onClick={(e) => {
          if (bodySelecting.current) {
            e.preventDefault();
            return;
          }
          const start = summaryDown.current;
          summaryDown.current = null;
          if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) {
            e.preventDefault();
          }
        }}
      >
          <HarnessStreamRow model={harnessModel} shimmerName={false} />
          <Icon name="chevron" size={12} className="chev stream-row-lead" />
        </summary>
      {trimmed ? (
        <div
          className={`activity-stream-thought-body${live ? " activity-stream-thought-body--live" : ""}`.trim()}
          onPointerDown={() => {
            bodySelecting.current = true;
          }}
        >
          <Markdown text={trimmed} profile="thought" streaming={live} onOpenFile={onOpenFile} />
        </div>
      ) : live ? (
        <div className="activity-stream-thought-body activity-stream-thought-body--pending">
          <p className="activity-stream-thought-body-empty-hint">{t("stream.thoughtBodyPending")}</p>
        </div>
      ) : null}
    </details>
  );
}
