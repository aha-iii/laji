import type { ContextBreakdownItem, ContextCompactedItem, QueryRefinedItem } from "@laji/client-core/shared/model";
import { formatTokens } from "../format";
import { useT } from "../i18n";

/** Context budget / query diagnostics for the debug popover (Context Plane V2). */
export function ContextPanel({
  breakdown,
  queryRefined = null,
  lastCompaction = null,
}: {
  breakdown: ContextBreakdownItem | null;
  queryRefined?: QueryRefinedItem | null;
  lastCompaction?: ContextCompactedItem | null;
}) {
  const t = useT();
  if (!breakdown && !queryRefined && !lastCompaction) return null;

  const pressureTotal = breakdown?.requestPressureTokens ?? 0;
  const prefixSharePct =
    breakdown && pressureTotal > 0
      ? Math.min(100, Math.round((breakdown.staticPrefixTokens / pressureTotal) * 100))
      : 0;
  const staticShare =
    pressureTotal > 0 && breakdown
      ? Math.max(0, (breakdown.staticPrefixTokens / pressureTotal) * 100)
      : 0;
  const dynamicShare =
    pressureTotal > 0 && breakdown
      ? Math.max(0, (breakdown.dynamicContextTokens / pressureTotal) * 100)
      : 0;
  const historyShare =
    pressureTotal > 0 && breakdown
      ? Math.max(0, (breakdown.historyTokens / pressureTotal) * 100)
      : 0;

  const queries = queryRefined?.searchQueries ?? [];
  const listQueries = queries.filter((q) => q.length >= 24);
  const chipQueries = queries.filter((q) => q.length < 24);
  const displayList = listQueries.length > 0 ? listQueries : queries.slice(0, 1);
  const displayChips = listQueries.length > 0 ? chipQueries : queries.slice(1);

  return (
    <div className="context-debug-body" role="region" aria-label={t("context.panel.aria")}>
      {breakdown ? (
        <div className="context-debug-summary">
          <div className="context-debug-kpi-row">
            <div className="context-debug-kpi-main">
              <div className="context-debug-kpi-value">{formatTokens(breakdown.requestPressureTokens)}</div>
              <div className="context-debug-kpi-label">{t("context.panel.pressureLabel")}</div>
            </div>
            {prefixSharePct > 0 ? (
              <div className="context-debug-kpi-side">
                <div className="context-debug-kpi-value">{prefixSharePct}%</div>
                <div className="context-debug-kpi-label">{t("context.panel.prefixShare")}</div>
              </div>
            ) : null}
            {queryRefined?.intent ? (
              <div className="context-debug-kpi-side">
                <span className="context-debug-intent">{queryRefined.intent}</span>
                <div className="context-debug-kpi-label">{t("context.panel.intentLabel")}</div>
              </div>
            ) : null}
          </div>
          <div className="context-debug-stack" aria-hidden>
            {staticShare > 0 ? (
              <span className="context-debug-stack-seg static" style={{ width: `${staticShare}%` }} />
            ) : null}
            {dynamicShare > 0 ? (
              <span className="context-debug-stack-seg dynamic" style={{ width: `${dynamicShare}%` }} />
            ) : null}
            {historyShare > 0 ? (
              <span className="context-debug-stack-seg history" style={{ width: `${historyShare}%` }} />
            ) : null}
          </div>
          <div className="context-debug-legend">
            <span className="context-debug-legend-item">
              <span className="context-debug-legend-dot static" />
              {t("context.panel.static")} {formatTokens(breakdown.staticPrefixTokens)}
            </span>
            <span className="context-debug-legend-item">
              <span className="context-debug-legend-dot dynamic" />
              {t("context.panel.dynamic")} {formatTokens(breakdown.dynamicContextTokens)}
            </span>
            <span className="context-debug-legend-item">
              <span className="context-debug-legend-dot history" />
              {t("context.panel.history")} {formatTokens(breakdown.historyTokens)}
            </span>
          </div>
        </div>
      ) : null}

      {queries.length > 0 ? (
        <section className="context-debug-section">
          <div className="context-debug-section-title">{t("context.panel.queryRefine")}</div>
          {displayList.length > 0 ? (
            <ul className="context-debug-queries">
              {displayList.map((q) => (
                <li key={q}>{q}</li>
              ))}
            </ul>
          ) : null}
          {displayChips.length > 0 ? (
            <div className="context-debug-query-chips">
              {displayChips.map((q) => (
                <span key={q} className="context-debug-query-chip">
                  {q}
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {lastCompaction ? (
        <section className="context-debug-section">
          <div className="context-debug-section-title">{t("context.panel.compaction")}</div>
          <div className="context-debug-compact-row">
            <span className="context-debug-delta">
              <span className="context-debug-delta-from">{formatTokens(lastCompaction.beforeTokens)}</span>
              <span className="context-debug-delta-arrow">→</span>
              <span className="context-debug-delta-to">{formatTokens(lastCompaction.afterTokens)}</span>
              <span className="context-debug-delta-unit">tokens</span>
            </span>
            <span className="context-debug-sep" aria-hidden />
            <span className="context-debug-delta">
              <span className="context-debug-delta-from">{lastCompaction.messagesBefore}</span>
              <span className="context-debug-delta-arrow">→</span>
              <span className="context-debug-delta-to">{lastCompaction.messagesAfter}</span>
              <span className="context-debug-delta-unit">{t("context.panel.messagesUnit")}</span>
            </span>
          </div>
          <div className="context-debug-badges">
            {lastCompaction.summarizedByModel ? (
              <span className="context-debug-badge">{t("context.panel.summarizedByModel")}</span>
            ) : (
              <span className="context-debug-badge">{t("context.panel.mechanicalSummary")}</span>
            )}
            {(lastCompaction.prunedChars ?? 0) > 0 ? (
              <span className="context-debug-badge">
                {t("context.panel.pruned", { n: String(lastCompaction.prunedChars) })}
              </span>
            ) : null}
            {(lastCompaction.collapsedReads ?? 0) > 0 ? (
              <span className="context-debug-badge">
                {t("context.panel.collapsedReads", { n: String(lastCompaction.collapsedReads) })}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      {breakdown ? (
        <section className="context-debug-section">
          <div className="context-debug-section-title">{t("context.panel.distribution")}</div>
          <table className="context-debug-meter-table">
            <tbody>
              <ContextMeterRow
                label={t("context.panel.static")}
                value={breakdown.staticPrefixTokens}
                share={staticShare}
                tone="static"
              />
              <ContextMeterRow
                label={t("context.panel.dynamic")}
                value={breakdown.dynamicContextTokens}
                share={dynamicShare}
                tone="dynamic"
              />
              <ContextMeterRow
                label={t("context.panel.history")}
                value={breakdown.historyTokens}
                share={historyShare}
                tone="history"
              />
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}

function ContextMeterRow({
  label,
  value,
  share,
  tone,
}: {
  label: string;
  value: number;
  share: number;
  tone: "static" | "dynamic" | "history";
}) {
  return (
    <tr>
      <td className="context-debug-meter-label">{label}</td>
      <td className="context-debug-meter-bar">
        <span className="context-debug-meter-track">
          <span className={`context-debug-meter-fill ${tone}`} style={{ width: `${Math.round(share)}%` }} />
        </span>
      </td>
      <td className="context-debug-meter-num">{formatTokens(value)}</td>
      <td className="context-debug-meter-pct">{Math.round(share)}%</td>
    </tr>
  );
}
