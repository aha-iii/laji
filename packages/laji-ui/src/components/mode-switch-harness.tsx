import type { MessageKey } from "../i18n";

export const MODE_SWITCH_LABEL_KEY: Record<string, MessageKey> = {
  plan: "mode.plan",
  auto: "mode.auto",
  ask: "mode.ask",
  readonly: "mode.readonly",
};

export function isPlanTargetMode(targetMode: string): boolean {
  return targetMode.trim().toLowerCase() === "plan";
}

export function ModeHarnessTargetWord({ label, targetMode }: { label: string; targetMode: string }) {
  const plan = isPlanTargetMode(targetMode);
  return (
    <span className={`mode-harness-target-word${plan ? " mode-harness-target-word--plan" : ""}`}>{label}</span>
  );
}
