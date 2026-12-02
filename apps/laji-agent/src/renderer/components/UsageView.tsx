// Token usage report: daemon GetUsage when available, otherwise the local RunMetrics ledger.

import { useCallback, useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { formatUsd } from "@laji/client-core/shared/model";

import type { UsageGroupBy, UsageReport, UsageRowView } from "../../shared/usage";
import { invoke } from "../bridge";
import { useT } from "../i18n";

interface Props {
  workspacePath: string | null;
  onNotify(level: "info" | "error", message: string): void;
}

export function UsageView({ workspacePath, onNotify }: Props) {
  const t = useT();
  const [groupBy, setGroupBy] = useState<UsageGroupBy>("day");
  const [currentWorkspaceOnly, setCurrentWorkspaceOnly] = useState(true);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke("usage:report", {
        query: {
          groupBy,
          workspaceRoot: currentWorkspaceOnly && workspacePath ? workspacePath : "",
          sinceMs: 0,
          untilMs: 0,
        },
      });
      setReport(res);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      setError(detail);
      onNotify("error", detail);
    } finally {
      setLoading(false);
    }
  }, [groupBy, currentWorkspaceOnly, workspacePath, onNotify]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rows = report?.rows ?? [];
  const totals = report?.totals;
  const keyHeader = groupBy === "day" ? t("usage.col.day") : t("usage.col.model");

  return (
    <div className="nd-page nd-usage">
      <header className="nd-page-header">
        <div>
          <h1>{t("usage.title")}</h1>
          <p className="nd-page-sub">{t("usage.subtitle")}</p>
        </div>
        <div className="nd-page-actions">
          <button className="btn btn-secondary btn-sm" onClick={() => void refresh()} disabled={loading}>
            <Icon name="refresh" size={12} /> {t("settings.mcp.refresh")}
          </button>
        </div>
      </header>

      <div className="nd-connectors-toolbar">
        <div className="nd-filter-chips">
          {(["day", "model"] as const).map((g) => (
            <button key={g} type="button" className={`nd-filter-chip ${groupBy === g ? "active" : ""}`} onClick={() => setGroupBy(g)}>
              {t(g === "day" ? "usage.group.day" : "usage.group.model")}
            </button>
          ))}
        </div>
        <label className="nd-usage-scope">
          <input
            type="checkbox"
            checked={currentWorkspaceOnly}
            disabled={workspacePath === null}
            onChange={(e) => setCurrentWorkspaceOnly(e.target.checked)}
          />
          {t("usage.scope.workspace")}
        </label>
      </div>

      {report && (
        <div className="nd-usage-meta">
          <span className={`nd-usage-source ${report.source}`}>{t(report.source === "daemon" ? "usage.source.daemon" : "usage.source.local")}</span>
          {report.fallbackReason && <span className="nd-usage-fallback">{t("usage.fallback", { reason: report.fallbackReason })}</span>}
        </div>
      )}

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : loading && report === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : rows.length === 0 ? (
        <div className="nd-page-empty">{t("usage.empty")}</div>
      ) : (
        <div className="nd-usage-table-wrap">
          <table className="nd-usage-table">
            <thead>
              <tr>
                <th>{keyHeader}</th>
                {groupBy === "day" && <th>{t("usage.col.models")}</th>}
                <th className="num">{t("usage.col.input")}</th>
                <th className="num">{t("usage.col.output")}</th>
                <th className="num">{t("usage.col.cache")}</th>
                <th className="num">{t("usage.col.calls")}</th>
                <th className="num">{t("usage.col.runs")}</th>
                <th className="num">{t("usage.col.cost")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <UsageRow key={row.key} row={row} showModels={groupBy === "day"} />
              ))}
            </tbody>
            {totals && totals.runs > 0 && (
              <tfoot>
                <tr>
                  <th>{t("usage.total")}</th>
                  {groupBy === "day" && <td />}
                  <td className="num">{formatTokens(totals.inputTokens)}</td>
                  <td className="num">{formatTokens(totals.outputTokens)}</td>
                  <td className="num">{formatTokens(totals.cacheReadTokens)}</td>
                  <td className="num">{totals.calls}</td>
                  <td className="num">{totals.runs}</td>
                  <td className="num">{formatUsd(totals.costUsdMicros)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
  );
}

function UsageRow({ row, showModels }: { row: UsageRowView; showModels: boolean }) {
  return (
    <tr>
      <td title={row.key}>{row.key}</td>
      {showModels && (
        <td className="muted" title={row.model}>
          {row.model || "—"}
        </td>
      )}
      <td className="num">{formatTokens(row.inputTokens)}</td>
      <td className="num">{formatTokens(row.outputTokens)}</td>
      <td className="num">{formatTokens(row.cacheReadTokens)}</td>
      <td className="num">{row.calls}</td>
      <td className="num">{row.runs}</td>
      <td className="num">{formatUsd(row.costUsdMicros)}</td>
    </tr>
  );
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
