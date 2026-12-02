import { useCallback, useEffect, useMemo, useState } from "react";

import { formatUsd } from "@laji/client-core/shared/model";

import { currentCalendarMonthRangeMs } from "../../shared/conversation-prefs";
import type { DesktopSettings } from "../../shared/settings";
import type { UsageReport } from "../../shared/usage";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function PlanUsageSettings({ draft, onCommit, onNotify }: Props) {
  const t = useT();
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [keyConfigured, setKeyConfigured] = useState<boolean | null>(null);

  const monthRange = useMemo(() => currentCalendarMonthRangeMs(), []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [usage, secret] = await Promise.all([
        invoke("usage:report", {
          query: { groupBy: "model", workspaceRoot: "", sinceMs: monthRange.sinceMs, untilMs: monthRange.untilMs },
        }),
        invoke("secrets:status", {}),
      ]);
      setReport(usage);
      setKeyConfigured(secret.effective || secret.present || secret.envPresent);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      onNotify("error", detail);
    } finally {
      setLoading(false);
    }
  }, [monthRange.sinceMs, monthRange.untilMs, onNotify]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const usedUsdMicros = report?.totals.costUsdMicros ?? 0;
  const usedUsd = usedUsdMicros / 1_000_000;
  const cap = draft.monthlyBudgetUsd;
  const meterOn = draft.monthlyBudgetEnabled && cap > 0;
  const ratio = meterOn ? Math.min(1, usedUsd / cap) : 1;
  const meterWarn = meterOn && ratio >= 0.8;

  const tabs: SettingsTab[] = [
    {
      id: "current",
      label: t("settings.plan.group.current"),
      content: (
        <div className="nd-settings-card">
          <div className="nd-settings-row nd-settings-row--top">
            <div className="nd-settings-plan-main">
              <h4>{t("settings.plan.tier.byok")}</h4>
              <p>{t("settings.plan.tier.byok.hint")}</p>
              <div className={`nd-settings-meter${meterWarn ? " warn" : ""}`} aria-hidden>
                <span style={{ width: `${meterOn ? ratio * 100 : 100}%` }} />
              </div>
              <p className="nd-settings-meter-label">
                {meterOn
                  ? t("settings.plan.meter.withCap", { used: formatUsd(usedUsdMicros), cap: cap.toFixed(2) })
                  : t("settings.plan.meter.noCap", { used: formatUsd(usedUsdMicros) })}
              </p>
            </div>
            <span className={`nd-settings-pill${keyConfigured === false ? "" : " ok"}`}>
              {keyConfigured === false ? t("settings.plan.status.noKey") : t("settings.plan.status.active")}
            </span>
          </div>
        </div>
      ),
    },
    {
      id: "month",
      label: t("settings.plan.group.month"),
      actions: (
        <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={() => void refresh()}>
          {t("settings.mcp.refresh")}
        </button>
      ),
      content: (
        <div className="nd-settings-card">
          {loading && report === null ? (
            <div className="nd-settings-row">
              <p>{t("settings.mcp.loading")}</p>
            </div>
          ) : (
            <>
              <div className="nd-settings-stats">
                <Stat value={formatUsd(usedUsdMicros)} label={t("settings.plan.stat.cost")} />
                <Stat value={formatTokens(report?.totals.inputTokens ?? 0)} label={t("usage.col.input")} />
                <Stat value={formatTokens(report?.totals.outputTokens ?? 0)} label={t("usage.col.output")} />
                <Stat value={formatTokens(report?.totals.cacheReadTokens ?? 0)} label={t("usage.col.cache")} />
                <Stat value={String(report?.totals.calls ?? 0)} label={t("usage.col.calls")} />
                <Stat value={String(report?.totals.runs ?? 0)} label={t("usage.col.runs")} />
              </div>
              {(report?.rows ?? []).map((row) => (
                <div className="nd-settings-row" key={row.key}>
                  <div>
                    <h4>{row.key || row.model || t("usage.col.model")}</h4>
                    <p>{t("settings.plan.modelRow", { calls: row.calls, runs: row.runs })}</p>
                  </div>
                  <span className="nd-settings-unit">{formatUsd(row.costUsdMicros)}</span>
                </div>
              ))}
              {(report?.rows.length ?? 0) === 0 && !loading && (
                <div className="nd-settings-row">
                  <p>{t("usage.empty")}</p>
                </div>
              )}
            </>
          )}
        </div>
      ),
    },
    {
      id: "budget",
      label: t("settings.plan.group.budget"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.plan.budget.enabled")}
            hint={t("settings.plan.budget.enabled.hint")}
            checked={draft.monthlyBudgetEnabled}
            onChange={(monthlyBudgetEnabled) => onCommit({ monthlyBudgetEnabled })}
          />
          <div className={`nd-settings-row${!draft.monthlyBudgetEnabled ? " nd-settings-row--muted" : ""}`}>
            <div>
              <h4>{t("settings.plan.budget.amount")}</h4>
              <p>{t("settings.plan.budget.amount.hint")}</p>
            </div>
            <div className="nd-settings-control">
              <BudgetStepper
                value={draft.monthlyBudgetUsd}
                disabled={!draft.monthlyBudgetEnabled}
                onChange={(monthlyBudgetUsd) => onCommit({ monthlyBudgetUsd })}
              />
              <span className="nd-settings-unit">USD</span>
            </div>
          </div>
        </div>
      ),
    },
  ];
  return <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.plan")} />;
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="nd-settings-stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function ToggleRow({
  title,
  hint,
  checked,
  onChange,
}: {
  title: string;
  hint: string;
  checked: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <label className="nd-switch">
        <input type="checkbox" checked={checked} aria-label={title} onChange={(e) => onChange(e.target.checked)} />
        <span className="nd-switch-track" />
      </label>
    </div>
  );
}

function BudgetStepper({ value, disabled, onChange }: { value: number; disabled: boolean; onChange(n: number): void }) {
  const t = useT();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const step = 10;
  return (
    <div className={`nd-settings-stepper${!Number.isFinite(Number(text)) || Number(text) < 1 ? " bad" : ""}`}>
      <button
        type="button"
        disabled={disabled}
        aria-label={t("settings.runtime.stepDown")}
        onClick={() => onChange(Math.max(1, value - step))}
      >
        −
      </button>
      <input
        inputMode="decimal"
        disabled={disabled}
        aria-label={t("settings.plan.budget.amount")}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const n = Number(next);
          if (Number.isFinite(n) && n >= 1 && n <= 10_000) onChange(Math.round(n));
        }}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={t("settings.runtime.stepUp")}
        onClick={() => onChange(Math.min(10_000, value + step))}
      >
        +
      </button>
    </div>
  );
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}
