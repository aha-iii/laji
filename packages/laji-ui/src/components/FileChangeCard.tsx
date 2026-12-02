import { useMemo } from "react";

import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";

import { fileBasename, fileExtension, hunkCardTone, resolveWritePreview, splitDiffHunks } from "../file-change-preview";
import { useT } from "../i18n";
import { FileDiffApprovalBar } from "./FileDiffApprovalBar";
import { FileDiffPreview } from "./FileDiffPreview";
import { openFilePathMenu } from "./FilePathMenuBus";
import { Icon } from "./Icon";

interface Props {
  path: string;
  toolName: string;
  argumentsJson: string;
  approvalPreview?: string;
  output?: string;
  writePreview?: string;
  failed?: boolean;
  running?: boolean;
  pendingApproval?: boolean;
  runId?: string;
  approval?: ApprovalInfo;
  onApprove?(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenFile(path: string): void;
  onOpenDiff?(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  callId?: string;
  /** Activity stream write-harness: preview + approval only (no card head). */
  presentation?: "card" | "harness";
}

function DiffCardHead({
  path,
  ext,
  running,
  failed,
  added,
  removed,
  onOpenFile,
}: {
  path: string;
  ext: string;
  running: boolean;
  failed: boolean;
  added: number;
  removed: number;
  onOpenFile(path: string): void;
}) {
  const t = useT();
  return (
    <summary className="file-diff-head">
      <Icon name="chevron" size={13} className="file-diff-chev" />
      <span className={`file-diff-lang file-ext-${ext || "unknown"}`} aria-hidden>
        {ext ? ext.slice(0, 3).toUpperCase() : "TXT"}
      </span>
      <button
        type="button"
        className="file-diff-fname"
        title={path}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenFile(path);
        }}
        onContextMenuCapture={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openFilePathMenu(path, e.clientX, e.clientY);
        }}
      >
        {fileBasename(path)}
      </button>
      <span className="spacer" />
      {running ? (
        <span className="file-change-running" aria-label={t("stream.editing")}>
          <span className="spinner" aria-hidden />
        </span>
      ) : (
        <span className="file-diff-stats">
          {added > 0 && <span className="file-diff-stat-add">+{added}</span>}
          {removed > 0 && <span className="file-diff-stat-del">−{removed}</span>}
          {failed && (
            <span className="file-change-badge file-change-badge-fail">
              <Icon name="x" size={11} />
            </span>
          )}
        </span>
      )}
    </summary>
  );
}

function cardClassName(
  tone: string,
  opts: { failed?: boolean; running?: boolean; pendingApproval?: boolean },
): string {
  let cls = `file-change-card file-diff-card file-diff-card-${tone}`;
  if (opts.failed) cls += " file-diff-card-failed";
  if (opts.running) cls += " file-diff-card-running";
  if (opts.pendingApproval) cls += " file-diff-card-pending";
  return cls;
}

/** Per-file change card(s); one collapsible card per diff hunk. */
export function FileChangeCard({
  path,
  toolName,
  argumentsJson,
  approvalPreview,
  output,
  writePreview,
  failed = false,
  running = false,
  pendingApproval = false,
  runId,
  approval,
  onApprove,
  onOpenFile,
  presentation = "card",
}: Props) {
  const preview = resolveWritePreview(toolName, argumentsJson, approvalPreview, output, writePreview);
  const hunks = useMemo(
    () => (preview !== "" ? splitDiffHunks(preview) : []),
    [preview, toolName, argumentsJson, approvalPreview, output, writePreview],
  );
  const ext = fileExtension(path);
  const showApproval =
    pendingApproval && approval?.decision === "pending" && runId !== undefined && onApprove !== undefined;

  const approvalBar =
    showApproval && approval && runId && onApprove ? (
      <FileDiffApprovalBar runId={runId} approval={approval} onApprove={onApprove} />
    ) : null;

  if (presentation === "harness") {
    if (hunks.length === 0) {
      return approvalBar;
    }
    return (
      <div
        className={`file-change-harness-body${pendingApproval ? " file-change-harness-body--pending" : ""}${failed ? " file-change-harness-body--failed" : ""}`}
      >
        <div className="write-diff-pane">
          {hunks.length === 1 ? (
            <FileDiffPreview path={path} hunk={hunks[0]!} />
          ) : (
            <div className="file-change-stack">
              {hunks.map((hunk, idx) => (
                <FileDiffPreview key={`${path}-hunk-${idx}`} path={path} hunk={hunk} />
              ))}
            </div>
          )}
        </div>
        {approvalBar}
      </div>
    );
  }

  if (running && hunks.length === 0) {
    return (
      <details className={cardClassName("added", { running: true, pendingApproval })} defaultOpen>
        <DiffCardHead path={path} ext={ext} running failed={false} added={0} removed={0} onOpenFile={onOpenFile} />
        {approvalBar}
      </details>
    );
  }

  if (hunks.length === 0) {
    return (
      <details className={cardClassName("added", { failed, pendingApproval })} defaultOpen>
        <DiffCardHead path={path} ext={ext} running={false} failed={failed} added={0} removed={0} onOpenFile={onOpenFile} />
        {approvalBar}
      </details>
    );
  }

  const totals = hunks.reduce(
    (acc, h) => ({ added: acc.added + h.added, removed: acc.removed + h.removed }),
    { added: 0, removed: 0 },
  );
  const tone = hunks.length === 1 ? hunkCardTone(hunks[0]!) : totals.removed > 0 ? "mixed" : "added";
  const cardRunning = running;

  if (hunks.length === 1) {
    return (
      <details
        className={cardClassName(tone, { failed, running: cardRunning, pendingApproval })}
        defaultOpen
      >
        <DiffCardHead
          path={path}
          ext={ext}
          running={cardRunning}
          failed={failed}
          added={hunks[0]!.added}
          removed={hunks[0]!.removed}
          onOpenFile={onOpenFile}
        />
        <FileDiffPreview path={path} hunk={hunks[0]!} />
        {approvalBar}
      </details>
    );
  }

  return (
    <details
      className={cardClassName(tone, { failed, running: cardRunning, pendingApproval })}
      defaultOpen
    >
      <DiffCardHead
        path={path}
        ext={ext}
        running={cardRunning}
        failed={failed}
        added={totals.added}
        removed={totals.removed}
        onOpenFile={onOpenFile}
      />
      <div className="file-change-stack">
        {hunks.map((hunk, idx) => (
          <FileDiffPreview key={`${path}-hunk-${idx}`} path={path} hunk={hunk} />
        ))}
      </div>
      {approvalBar}
    </details>
  );
}
