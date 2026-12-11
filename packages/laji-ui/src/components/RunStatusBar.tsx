/**
 * Run status bar — one pinned line under the activity stream, above the composer.
 *
 * Layout: `spinner · chip ｜ quip ｜ ◇ tokens · elapsed`.
 *
 * - The chip names what is happening **now** and comes from the activity stream
 *   (`deriveRunStatusScenario`); the quip next to it is atmosphere only and rotates.
 * - Tokens come from the same `RunMetrics` the finished-run footer uses, so the ◇ figure
 *   never disagrees with the run's own summary.
 * - The bar is display-only: no expand, no cancel — `RunView` history already carries the
 *   step detail, and cancelling lives in the composer's run controls.
 * - Renders nothing once the run reaches a terminal status.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { RunView } from "@laji/client-core/shared/model";
import { formatDuration, formatTokens, formatTokensExact } from "../format";
import { useI18n, type MessageKey } from "../i18n";
import { hasRunStatusQuips, pickRunStatusQuip, QUIP_ROTATE_MS } from "../run-status-quips";
import { deriveRunStatusScenario, type RunStatusScenario } from "../run-status-scenario";
import { Icon } from "./Icon";

/** Elapsed-time refresh interval. */
const TICK_MS = 1_000;

const CHIP_KEY: Record<RunStatusScenario, MessageKey> = {
  preparing: "runStatusBar.chip.preparing",
  thinking: "runStatusBar.chip.thinking",
  nextStep: "runStatusBar.chip.nextStep",
  shell: "runStatusBar.chip.shell",
  explore: "runStatusBar.chip.explore",
  edit: "runStatusBar.chip.edit",
  websearch: "runStatusBar.chip.websearch",
  tool: "runStatusBar.chip.tool",
  subagent: "runStatusBar.chip.subagent",
  answer: "runStatusBar.chip.answer",
  compact: "runStatusBar.chip.compact",
};

export function RunStatusBar({
  run,
  onContextMenu,
}: {
  run: RunView | null;
  /** 右键状态条（桌面用来弹「隐藏运行状态条」）；不传 = 无菜单。 */
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now());
  const scenario = useMemo(() => (run ? deriveRunStatusScenario(run.items) : null), [run]);
  const [quip, setQuip] = useState<string | null>(null);
  const quipRef = useRef<string | null>(null);

  // A replayed run (history / subagent overlay `streamRun` backfill) is not live: its events
  // arrive one by one, so until the terminal status event lands the run reads non-terminal
  // and the bar would flash「准备中」over a conversation that ended long ago.
  const live = run != null && !run.replay && !isTerminalStatus(run.status);

  /**
   * 流断了、主机正在从 `lastSeq` 续传。工作本身可能还在 daemon 那边跑，所以这行不能装作
   * 「上一秒在跑 shell」：chip 换成流的状态，quip 也停下（断流时抖机灵读起来像在敷衍）。
   */
  const reconnecting = live && run?.streamState === "reconnecting";

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [live]);

  // Rotate the atmosphere line; a scenario switch swaps it immediately instead of waiting
  // out the current interval (the chip already moved, a stale quip would read as lag).
  useEffect(() => {
    if (!live || reconnecting || scenario == null || !hasRunStatusQuips(locale)) {
      quipRef.current = null;
      setQuip(null);
      return;
    }
    const swap = () => {
      const next = pickRunStatusQuip(locale, scenario, quipRef.current);
      quipRef.current = next;
      setQuip(next);
    };
    swap();
    const timer = setInterval(swap, QUIP_ROTATE_MS);
    return () => clearInterval(timer);
  }, [live, reconnecting, scenario, locale]);

  if (run == null || scenario == null || !live) return null;

  const metrics = run.metrics;
  const totalTokens = metrics ? metrics.inputTokens + metrics.outputTokens : 0;
  const elapsed = Math.max(0, now - run.createdAtMs);
  const tokensTitle = metrics
    ? t("runStatusBar.tokens.title", {
        total: formatTokensExact(totalTokens),
        input: formatTokensExact(metrics.inputTokens),
        output: formatTokensExact(metrics.outputTokens),
      })
    : "";

  const chipText = reconnecting
    ? run.streamAttempt != null && run.streamAttemptMax != null
      ? t("runStatusBar.chip.reconnectingAttempt", {
          attempt: String(run.streamAttempt),
          max: String(run.streamAttemptMax),
        })
      : t("runStatusBar.chip.reconnecting")
    : t(CHIP_KEY[scenario]);

  return (
    // Not a live region: the chip only changes between scenarios and the quip rotates on a
    // timer — announcing either would just be noise.
    <div
      className="run-status-bar"
      data-scenario={scenario}
      data-stream-state={reconnecting ? "reconnecting" : undefined}
      onContextMenu={onContextMenu}
    >
      <span className="run-status-bar-spinner" aria-hidden />
      <span className="run-status-bar-chip">{chipText}</span>
      {quip != null ? (
        <>
          <span className="run-status-bar-sep" aria-hidden />
          <span key={quip} className="run-status-bar-quip">
            {quip}
          </span>
        </>
      ) : null}
      <span className="run-status-bar-meta">
        {totalTokens > 0 ? (
          <span className="run-status-bar-tokens" title={tokensTitle}>
            <Icon name="diamond" size={11} />
            <strong>{formatTokens(totalTokens)}</strong>
          </span>
        ) : null}
        <span className="run-status-bar-elapsed">{formatDuration(elapsed)}</span>
      </span>
    </div>
  );
}
