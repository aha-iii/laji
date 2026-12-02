import { useMemo, useState } from "react";

import {
  diffStats,
  parseApplyPatchHunks,
  parseUnifiedDiff,
  type ApplyPatchHunk,
} from "@laji/client-core/shared/diff";
import { useI18n } from "../i18n";

/** Lines shown before the "show all" control; the daemon already caps previews at ~200 lines. */
const COLLAPSED_LINES = 60;

export interface DiffViewProps {
  text: string;
  /** When set, show per-hunk accept/reject toggles for apply_patch approvals. */
  patchHunks?: ApplyPatchHunk[] | null;
  rejectedHunks?: ReadonlySet<number>;
  onToggleHunk?: (index: number, accepted: boolean) => void;
}

export function DiffView({ text, patchHunks, rejectedHunks, onToggleHunk }: DiffViewProps) {
  const { tn, t } = useI18n();
  const lines = useMemo(() => parseUnifiedDiff(text), [text]);
  const stats = useMemo(() => diffStats(lines), [lines]);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? lines : lines.slice(0, COLLAPSED_LINES);
  const hidden = lines.length - visible.length;
  const interactive = patchHunks != null && patchHunks.length > 0 && onToggleHunk != null;

  if (interactive) {
    return (
      <div className="diff">
        <div className="diff-stats">
          <span className="diff-add">+{stats.added}</span>
          <span className="diff-del">−{stats.removed}</span>
          <span className="muted">{tn("diff.hunks", patchHunks!.length)}</span>
        </div>
        {patchHunks!.map((h) => {
          const accepted = !rejectedHunks?.has(h.index);
          return (
            <div key={h.index} className={`diff-hunk ${accepted ? "diff-hunk-on" : "diff-hunk-off"}`}>
              <div className="diff-hunk-head">
                <span className="muted">{t("diff.hunk", { n: String(h.index + 1) })}</span>
                <span className="spacer" />
                <button
                  type="button"
                  className={accepted ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"}
                  onClick={() => onToggleHunk!(h.index, !accepted)}
                >
                  {accepted ? tn("diff.hunkAccept") : tn("diff.hunkReject")}
                </button>
              </div>
              <pre className="diff-body diff-hunk-body">
                <div className="diff-line diff-del">{h.old.split("\n").map((l, i) => (
                  <div key={`o${i}`}>-{l}</div>
                ))}</div>
                <div className="diff-line diff-add">{h.new.split("\n").map((l, i) => (
                  <div key={`n${i}`}>+{l}</div>
                ))}</div>
              </pre>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="diff">
      <div className="diff-stats">
        <span className="diff-add">+{stats.added}</span>
        <span className="diff-del">−{stats.removed}</span>
        <span className="muted">{tn("diff.lines", lines.length)}</span>
      </div>
      <pre className="diff-body">
        {visible.map((l, i) => (
          <div key={i} className={`diff-line diff-${l.kind}`}>
            {l.text === "" ? " " : l.text}
          </div>
        ))}
      </pre>
      {hidden > 0 && (
        <button className="link-btn" onClick={() => setExpanded(true)}>
          {tn("diff.showMore", hidden)}
        </button>
      )}
    </div>
  );
}

/** Convenience: parse apply_patch hunks from tool arguments. */
export function patchHunksFromArgs(argumentsJson: string): ApplyPatchHunk[] | null {
  return parseApplyPatchHunks(argumentsJson);
}
