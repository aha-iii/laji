import type { ModeSwitchItem } from "@laji/client-core/shared/model";
import { useI18n } from "../i18n";
import { countThoughtUnits } from "../cursor-stream";
import { ThoughtDetailsBlock } from "./ThoughtDetailsBlock";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { MODE_SWITCH_LABEL_KEY, ModeHarnessTargetWord, isPlanTargetMode } from "./mode-switch-harness";

/** Settled mode switch: standard Think (if reason) + Mode harness status row. */
export function ModeSwitchActivity({ item }: { item: ModeSwitchItem }) {
  const { t, tn } = useI18n();
  const modeKey = MODE_SWITCH_LABEL_KEY[item.targetMode] ?? "mode.auto";
  const modeLabel = t(modeKey);
  const reason = item.reason.trim();
  const reasonWords = reason === "" ? 0 : countThoughtUnits(reason);
  const pending = item.decision === "pending";
  const approved = item.decision === "approved";
  const isPlan = isPlanTargetMode(item.targetMode);

  const nameOverride = pending ? (
    t("modeSwitch.switchingTo", { mode: modeLabel })
  ) : approved ? (
    <>
      {t("modeSwitch.harnessSwitchedPrefix")}{" "}
      <ModeHarnessTargetWord label={modeLabel} targetMode={item.targetMode} />
    </>
  ) : (
    t("modeSwitch.harnessSkipped")
  );

  return (
    <div
      className={`mode-harness-block mode-harness-block--settled${isPlan && approved ? " mode-harness-block--target-plan" : ""}`}
      role="status"
      aria-live="polite"
    >
      {reason !== "" ? (
        <ThoughtDetailsBlock words={reasonWords} text={reason} live={pending} tn={tn} t={t} />
      ) : null}
      <div className="mode-harness-status-row">
        <span className="stream-row-lead mode-harness-lead" aria-hidden />
        <HarnessStreamRow
          model={{
            cat: "mode",
            tagLabel: "Mode",
            name: "",
            live: pending,
          }}
          shimmerName={false}
          nameOverride={nameOverride}
        />
      </div>
    </div>
  );
}
