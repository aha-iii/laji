import { useEffect, useRef, useState } from "react";

import type { ModeSwitchItem } from "@laji/client-core/shared/model";
import type { ModeSwitchChoice } from "@laji/client-core/shared/messages";
import { useT } from "../i18n";
import { HarnessDetailActions, HarnessDetailLayer } from "./HarnessDetailActions";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";
import { MODE_SWITCH_LABEL_KEY, ModeHarnessTargetWord, isPlanTargetMode } from "./mode-switch-harness";

interface Props {
  runId: string;
  item: ModeSwitchItem;
  onDecide(runId: string, callId: string, choice: ModeSwitchChoice): void;
  /** Countdown before auto-decline (ms). 0 = no auto-decline. */
  countdownMs?: number;
}

const DEFAULT_COUNTDOWN_MS = 15_000;

/** Mode switch pending: harness row + detail chips + countdown (timeout = reject). */
export function ModeSwitchCard({
  runId,
  item,
  onDecide,
  countdownMs = DEFAULT_COUNTDOWN_MS,
}: Props) {
  const t = useT();
  const pending = item.decision === "pending";
  const modeKey = MODE_SWITCH_LABEL_KEY[item.targetMode] ?? "mode.auto";
  const modeLabel = t(modeKey);
  const reason = item.reason.trim();
  const isPlan = isPlanTargetMode(item.targetMode);
  const decidedRef = useRef(false);
  const [remainingMs, setRemainingMs] = useState(countdownMs);

  useEffect(() => {
    if (!pending || countdownMs <= 0) return;
    decidedRef.current = false;
    setRemainingMs(countdownMs);
    const started = Date.now();
    const timer = setInterval(() => {
      const left = Math.max(0, countdownMs - (Date.now() - started));
      setRemainingMs(left);
      if (left <= 0 && !decidedRef.current) {
        decidedRef.current = true;
        onDecide(runId, item.callId, "reject");
      }
    }, 200);
    return () => clearInterval(timer);
  }, [pending, countdownMs, runId, item.callId, onDecide]);

  const decide = (choice: ModeSwitchChoice) => {
    if (!pending || decidedRef.current) return;
    decidedRef.current = true;
    onDecide(runId, item.callId, choice);
  };

  const progress = countdownMs > 0 ? remainingMs / countdownMs : 0;

  if (!pending) return null;

  return (
    <div
      className={`interaction-harness-unit mode-harness-block mode-harness-block--pending${isPlan ? " mode-harness-block--target-plan" : ""}`}
      role="group"
      aria-label={t("modeSwitch.aria")}
    >
      <div className="mode-harness-status-row">
        <span className="stream-row-lead mode-harness-lead" aria-hidden />
        <HarnessStreamRow
          model={{
            cat: "mode",
            tagLabel: "Mode",
            name: "",
            live: true,
          }}
          shimmerName={false}
          nameOverride={
            <>
              {t("modeSwitch.switchTo")}{" "}
              <ModeHarnessTargetWord label={modeLabel} targetMode={item.targetMode} />
            </>
          }
        />
      </div>
      <HarnessDetailLayer pending>
        {reason !== "" ? <p className="harness-detail-blurb">{reason}</p> : null}
        <HarnessDetailActions
          actions={[
            {
              key: "skip",
              label: t("modeSwitch.skip"),
              onClick: () => decide("reject"),
            },
            {
              key: "switch",
              label: (
                <>
                  {t("modeSwitch.switch")} <Icon name="enter" size={12} aria-hidden />
                </>
              ),
              variant: "primary",
              onClick: () => decide("approve"),
            },
          ]}
        />
        {countdownMs > 0 ? (
          <div className="mode-harness-countdown" aria-hidden>
            <div className="mode-harness-countdown-bar" style={{ transform: `scaleX(${progress})` }} />
          </div>
        ) : null}
      </HarnessDetailLayer>
    </div>
  );
}
