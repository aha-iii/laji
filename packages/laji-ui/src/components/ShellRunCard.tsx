import { useEffect, useRef, useState, type WheelEvent } from "react";

import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";
import { formatDuration } from "../format";
import { useT } from "../i18n";
import {
  detectShellWaitReason,
  isShellIdlePromptTimeoutOutput,
  isShellWallTimeoutOutput,
  type ShellWaitReason,
} from "../shell-boundary";
import { shellToolBadge } from "../stream-tool-labels";
import { HarnessDetailActions, HarnessDetailLayer } from "./HarnessDetailActions";
import { ApprovalReasonNotice } from "./ApprovalReasonNotice";
import { FileDiffApprovalBar } from "./FileDiffApprovalBar";
import { Icon } from "./Icon";

interface Props {
  command: string;
  /** Model-supplied one-liner shown above the command. */
  /** Card-head text (ShellRunCard only — the harness body shows `$ command` instead). */
  description?: string;
  /** Fallback title when description is empty (timeline detail / tool summary). */
  detail?: string;
  output: string;
  running: boolean;
  failed: boolean;
  elapsedMs?: number;
  /** Wall timeout budget (from tool args); shown while running. */
  timeoutMs?: number;
  /** Expand body by default (running cards always expand). */
  defaultExpanded?: boolean;
  /** Stop this command only (CancelTool KILL); the run continues. Omitted = no stop control. */
  onStop?(): void;
  /** Detach shell wait — run continues while command keeps executing in background. */
  onRunInBackground?(): void;
  /** Pending shell approval — same Accept/Reject bar as write diffs. */
  pendingApproval?: {
    runId: string;
    approval: ApprovalInfo;
    onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  };
  /** Policy reason shown above the approval bar. */
  approvalReason?: string;
}

/** Collapsible shell card: header + `$` command + scrollable output. */
export function ShellRunCard({
  command,
  description = "",
  detail = "",
  output,
  running,
  failed,
  elapsedMs,
  timeoutMs,
  defaultExpanded = false,
  onStop,
  onRunInBackground,
  pendingApproval,
  approvalReason,
}: Props) {
  const t = useT();
  const outputScrollRef = useRef<HTMLDivElement>(null);
  const pending = pendingApproval?.approval.decision === "pending";
  const [expanded, setExpanded] = useState(defaultExpanded || running || pending);

  useEffect(() => {
    if (running || pending) setExpanded(true);
    else setExpanded(defaultExpanded);
  }, [running, defaultExpanded, pending]);

  useEffect(() => {
    const el = outputScrollRef.current;
    if (!el || !running) return;
    el.scrollTop = el.scrollHeight;
  }, [output, running]);

  const trapOutputWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    const atTop = el.scrollTop <= 0;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) return;
    e.stopPropagation();
  };

  const showOutput = running || output.trim() !== "";
  const waitReason: ShellWaitReason | null = running ? detectShellWaitReason(output) : null;
  const timedOut = failed && (isShellWallTimeoutOutput(output) || isShellIdlePromptTimeoutOutput(output));
  const title =
    description.trim() !== ""
      ? description.trim()
      : detail.trim() !== ""
        ? detail.trim()
        : timedOut
          ? isShellIdlePromptTimeoutOutput(output)
            ? t("stream.shellIdlePromptTimeout")
            : t("stream.shellWallTimeout")
          : failed
            ? t("stream.commandFailed")
            : t("stream.ranCommand");
  const badge = shellToolBadge(command);
  const showTimeoutBudget = running && timeoutMs !== undefined && timeoutMs > 0 && elapsedMs !== undefined;
  const nearTimeout = showTimeoutBudget && elapsedMs! >= timeoutMs! * 0.85;

  const reason = approvalReason?.trim() || pendingApproval?.approval.reason?.trim() || "";

  return (
    <details
      className={`shell-run-card${running ? " shell-run-card-live" : ""}${failed ? " shell-run-card-failed" : ""}${pending ? " shell-run-card-pending" : ""}${expanded ? " shell-run-card-open" : ""}`}
      open={expanded}
      onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="shell-run-summary">
        <Icon name="chevron" size={13} className="shell-run-chev" />
        {running ? <span className="spinner" aria-hidden /> : <Icon name="terminal" size={12} className="shell-run-icon" />}
        <span className="shell-run-desc-text">{title}</span>
        <span className="shell-run-tool-badge">{badge}</span>
        {showTimeoutBudget && (
          <span className={`shell-run-elapsed-head muted${nearTimeout ? " shell-run-timeout-warn" : ""}`}>
            {formatDuration(elapsedMs!)} / {formatDuration(timeoutMs!)}
          </span>
        )}
        {!running && elapsedMs !== undefined && elapsedMs > 0 && (
          <span className="shell-run-elapsed-head muted">{formatDuration(elapsedMs)}</span>
        )}
        {running && onRunInBackground ? (
          <button
            type="button"
            className="activity-stream-bg-btn shell-run-bg-btn"
            title={t("stream.runInBackground")}
            aria-label={t("stream.runInBackground")}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onRunInBackground();
            }}
          >
            {t("stream.runInBackground")}
          </button>
        ) : null}
        {running && onStop ? (
          <button
            type="button"
            className="shell-run-stop-btn"
            title={t("stream.stopCommand")}
            aria-label={t("stream.stopCommand")}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onStop();
            }}
          >
            <Icon name="stop" size={11} />
          </button>
        ) : null}
      </summary>
      <div className="shell-run-body">
        {waitReason && (
          <div className="shell-run-wait-banner" role="status">
            {waitReason === "oauth"
              ? t("stream.shellWaitOAuth")
              : waitReason === "password"
                ? t("stream.shellWaitPassword")
                : t("stream.shellWaitStdin")}
            {onStop ? ` ${t("stream.shellWaitStopHint")}` : ""}
          </div>
        )}
        <div className="shell-run-command-block" aria-label={t("stream.ranCommand")}>
          <span className="shell-run-prompt">$</span>
          <ShellCommandHighlight command={command} />
        </div>
        {showOutput && (
          <div
            ref={outputScrollRef}
            className="shell-run-output-scroll"
            tabIndex={0}
            role="region"
            aria-label={t("stream.shellOutput")}
            onWheel={trapOutputWheel}
          >
            <pre className="shell-run-output" aria-live={running ? "polite" : undefined}>
              {output.trim() !== "" ? output : running ? t("stream.shellRunning") : ""}
            </pre>
          </div>
        )}
        {!running && elapsedMs !== undefined && elapsedMs > 0 && (
          <div className="shell-run-elapsed-inline muted">{formatDuration(elapsedMs)}</div>
        )}
        {reason !== "" && (
          <ApprovalReasonNotice
            text={reason}
            rawReason={pendingApproval?.approval.reason}
            source={pendingApproval?.approval.source}
            risk={pendingApproval?.approval.risk}
            timeoutSecs={pendingApproval?.approval.timeoutSecs}
            decision={pendingApproval?.approval.decision ?? "pending"}
          />
        )}
        {pending && pendingApproval && (
          <FileDiffApprovalBar
            runId={pendingApproval.runId}
            approval={pendingApproval.approval}
            onApprove={pendingApproval.onApprove}
          />
        )}
      </div>
    </details>
  );
}

/** `description` is omitted: the summary row carries it, the body shows the command instead. */
export type ShellRunHarnessBodyProps = Omit<
  Props,
  "defaultExpanded" | "timeoutMs" | "approvalReason" | "description"
>;

/** Harness detail: `$ command` + terminal pane + foot actions (no card summary). */
export function ShellRunHarnessBody({
  command,
  output,
  running,
  failed,
  onStop,
  onRunInBackground,
  pendingApproval,
}: ShellRunHarnessBodyProps) {
  const t = useT();
  const outputScrollRef = useRef<HTMLDivElement>(null);
  const pending = pendingApproval?.approval.decision === "pending";

  useEffect(() => {
    const el = outputScrollRef.current;
    if (!el || !running) return;
    el.scrollTop = el.scrollHeight;
  }, [output, running]);

  const trapOutputWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    const atTop = el.scrollTop <= 0;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) return;
    e.stopPropagation();
  };

  const showOutput = running || output.trim() !== "";
  const waitReason: ShellWaitReason | null = running ? detectShellWaitReason(output) : null;

  const footActions: {
    key: string;
    label: string;
    variant?: "primary" | "danger" | "default";
    onClick?: () => void;
  }[] = [];

  if (running && onRunInBackground) {
    footActions.push({ key: "bg", label: t("stream.runInBackground"), onClick: onRunInBackground });
  }
  if (running && onStop) {
    footActions.push({ key: "stop", label: t("stream.stopCommand"), variant: "danger", onClick: onStop });
  }
  if (pending && pendingApproval) {
    footActions.push({
      key: "accept",
      label: t("approval.accept"),
      variant: "primary",
      onClick: () => pendingApproval.onApprove(pendingApproval.runId, pendingApproval.approval.callId, "allow"),
    });
    footActions.push({
      key: "reject",
      label: t("approval.reject"),
      variant: "danger",
      onClick: () => pendingApproval.onApprove(pendingApproval.runId, pendingApproval.approval.callId, "deny"),
    });
  }

  return (
    <HarnessDetailLayer pending={pending}>
      {waitReason ? (
        <div className="shell-run-wait-banner" role="status">
          {waitReason === "oauth"
            ? t("stream.shellWaitOAuth")
            : waitReason === "password"
              ? t("stream.shellWaitPassword")
              : t("stream.shellWaitStdin")}
          {onStop ? ` ${t("stream.shellWaitStopHint")}` : ""}
        </div>
      ) : null}
      {command.trim() !== "" ? (
        <div className="shell-run-command-block" aria-label={t("stream.ranCommand")}>
          <span className="shell-run-prompt">$</span>
          <ShellCommandHighlight command={command} />
        </div>
      ) : null}
      {pending && !showOutput ? null : (
        <div className={`shell-terminal${failed ? " shell-terminal-failed" : ""}${running ? " shell-terminal-live-wrap" : ""}`}>
          {(running || showOutput) && (
            <div className="shell-terminal-bar">
              <span className="shell-terminal-bar-label">{t("stream.shellOutput")}</span>
              {running ? <span className="shell-terminal-live">{t("stream.shellRunning")}</span> : null}
              {!running && failed ? <span className="shell-terminal-exit shell-terminal-exit-fail">exit ≠ 0</span> : null}
              {!running && !failed && showOutput ? <span className="shell-terminal-exit">exit 0</span> : null}
            </div>
          )}
          <div
            ref={outputScrollRef}
            className="shell-run-output-scroll shell-harness-output-scroll"
            tabIndex={0}
            role="region"
            aria-label={t("stream.shellOutput")}
            onWheel={trapOutputWheel}
          >
            <pre className="shell-run-output shell-harness-output" aria-live={running ? "polite" : undefined}>
              {output.trim() !== "" ? output : running ? t("stream.shellRunning") : ""}
            </pre>
          </div>
        </div>
      )}
      {footActions.length > 0 ? (
        <div className="shell-harness-foot">
          <HarnessDetailActions actions={footActions} />
        </div>
      ) : null}
    </HarnessDetailLayer>
  );
}

/** Light syntax tint for shell commands. */
function ShellCommandHighlight({ command }: { command: string }) {
  const parts = highlightShellCommand(command);
  return (
    <code className="shell-run-command-text">
      {parts.map((p, i) =>
        p.kind === "plain" ? (
          <span key={i}>{p.text}</span>
        ) : (
          <span key={i} className={`shell-tok shell-tok-${p.kind}`}>
            {p.text}
          </span>
        ),
      )}
    </code>
  );
}

type TokKind = "plain" | "cmdlet" | "string" | "var";

function highlightShellCommand(command: string): { kind: TokKind; text: string }[] {
  const out: { kind: TokKind; text: string }[] = [];
  let i = 0;
  while (i < command.length) {
    const rest = command.slice(i);
    const ps = rest.match(/^([A-Z][a-z]+-[A-Z][a-zA-Z]+)/);
    if (ps) {
      out.push({ kind: "cmdlet", text: ps[1]! });
      i += ps[1]!.length;
      continue;
    }
    const str = rest.match(/^(['"])(?:\\.|(?!\1)[^\\])*\1/);
    if (str) {
      out.push({ kind: "string", text: str[0] });
      i += str[0].length;
      continue;
    }
    const varMatch = rest.match(/^\$[a-zA-Z_][\w]*/);
    if (varMatch) {
      out.push({ kind: "var", text: varMatch[0] });
      i += varMatch[0].length;
      continue;
    }
    out.push({ kind: "plain", text: rest[0]! });
    i += 1;
  }
  return out;
}
