import { useEffect, useMemo, useState, type ReactNode } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import { formatDuration, formatTokens, runElapsedMs, shortId } from "../format";
import { useT } from "../i18n";
import {
  buildToModelRunFallbackFields,
  isModelReturnInspectorStep,
  mergeTimelinesWithModelInteractions,
  parseStepUsage,
  type ModelInteractionsLoadResult,
  type ModelInteractionsMergeOptions,
} from "../model-interaction-log";
import {
  buildInspectorTimelines,
  type InspectorStep,
  type InspectorTimeline,
} from "../session-inspector-model";
import { ContextPanel } from "./ContextPanel";

type Tab = "overview" | "runs" | "context" | "storage";

function statusLabel(status: RunView["status"], t: ReturnType<typeof useT>): string {
  switch (status) {
    case "completed":
      return t("session.inspector.status.completed");
    case "failed":
      return t("session.inspector.status.failed");
    case "cancelled":
      return t("session.inspector.status.cancelled");
    case "executing":
    case "awaiting":
    case "created":
      return t("session.inspector.status.running");
    default:
      return status;
  }
}

function copyText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text.trim());
}

function modelReturnUsageLine(
  step: InspectorStep,
  metrics: RunView["metrics"],
  t: ReturnType<typeof useT>,
): string | null {
  if (!isModelReturnInspectorStep(step) && !parseStepUsage(step)) return null;
  const parsed = parseStepUsage(step);
  const input = parsed?.inputTokens ?? metrics?.inputTokens ?? 0;
  const output = parsed?.outputTokens ?? metrics?.outputTokens ?? 0;
  const cache = parsed?.cacheReadTokens ?? metrics?.cacheReadTokens ?? 0;
  const wall = parsed?.latencyMs ?? metrics?.wallMs ?? 0;
  if (input <= 0 && output <= 0 && cache <= 0) return null;
  const parts = [
    t("run.metrics.title", {
      input: formatTokens(input),
      output: formatTokens(output),
      cache: cache > 0 ? t("run.metrics.cache", { n: formatTokens(cache) }) : "",
    }),
  ];
  if (wall > 0) parts.push(formatDuration(wall));
  if (parsed?.scope === "run_total" || !parsed) parts.push(t("session.inspector.usageRunTotal"));
  return parts.join(" · ");
}

function StepTitle({ step }: { step: InspectorStep }) {
  if (step.toolName) {
    return (
      <span className="si-tool">
        {step.toolNs ? <span className="si-tool-ns">{step.toolNs}</span> : null}
        {step.toolName}
      </span>
    );
  }
  return <>{step.title}</>;
}

function WorkflowRail({
  timeline,
  stepIdx,
  onSelect,
  onJumpRun,
}: {
  timeline: InspectorTimeline;
  stepIdx: number;
  onSelect: (idx: number) => void;
  onJumpRun: (key: string) => void;
}) {
  const steps = timeline.steps;
  const par = timeline.parallel;
  const laneNs = par?.lanes.flatMap((l) => l.stepNs) ?? [];
  const afterN = par?.afterStepN ?? null;
  const maxLaneN = laneNs.length > 0 ? Math.max(...laneNs) : -1;
  const skip = new Set(laneNs);
  if (afterN != null) {
    for (const s of steps) {
      if (s.n > afterN && s.n <= maxLaneN) skip.add(s.n);
    }
  }

  const nodes: ReactNode[] = [];
  steps.forEach((s, i) => {
    if (skip.has(s.n)) return;
    if (nodes.length) nodes.push(<span key={`a-${s.n}`} className="si-wf-arrow">→</span>);
    nodes.push(
      <div key={`n-${s.n}`} className="si-wf-node">
        <button
          type="button"
          className={`kind-${s.cls}${i === stepIdx ? " on" : ""}`}
          onClick={() => onSelect(i)}
        >
          <span className="si-wn-n">#{s.n}</span>
          <span className="si-wn-t">
            {s.toolName ? s.toolName.slice(0, 10) : s.title.slice(0, 10)}
          </span>
          <span className={`si-wn-s ${s.status}`}>{s.statusText.split(" · ")[0]}</span>
        </button>
      </div>,
    );
    if (afterN != null && s.n === afterN && par) {
      nodes.push(<span key="a-par" className="si-wf-arrow">→</span>);
      nodes.push(
        <div key="par" className="si-wf-parallel">
          <div className="si-wf-fork-brace" aria-hidden />
          <div className="si-wf-lanes">
            {par.lanes.map((lane) => (
              <div key={lane.runKey} className={`si-wf-lane ${lane.mode}`}>
                <button
                  type="button"
                  className={`si-wf-lane-tag ${lane.mode}`}
                  onClick={() => onJumpRun(lane.runKey)}
                >
                  {lane.title}
                  <span>{lane.mode === "sync" ? "同步" : "异步"}</span>
                </button>
                <div className="si-wf-lane-nodes">
                  {lane.stepNs.map((n) => {
                    const idx = steps.findIndex((x) => x.n === n);
                    const st = idx >= 0 ? steps[idx] : null;
                    if (!st) return null;
                    return (
                      <button
                        key={n}
                        type="button"
                        className={`si-wf-lane-card ${lane.mode}${idx === stepIdx ? " on" : ""}`}
                        title={st.title}
                        onClick={() => onSelect(idx)}
                      >
                        <span className="si-wf-lane-card-task">{st.title}</span>
                        <span className={`si-wf-lane-card-st ${st.status}`}>{st.statusText}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className="si-wf-join-brace" aria-hidden />
        </div>,
      );
    }
  });

  return <div className="si-wf-rail">{nodes}</div>;
}

/** Session Inspector — layout aligned with session-inspector-latest.html prototype. */
export function SessionInspectorPanel({
  run,
  sessionId,
  sessionRuns = [],
  onClose,
  loadModelInteractions,
  loadMemoryOps,
}: {
  run: RunView | null;
  sessionId: string;
  /** All runs in the sidebar session — hydrates sub-agent child timelines. */
  sessionRuns?: readonly RunView[];
  onClose: () => void;
  /** Host reads `%LOCALAPPDATA%/laji/model-interactions/*.jsonl` (dev diagnostic). */
  loadModelInteractions?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<ModelInteractionsLoadResult>;
  /** Host reads `%LOCALAPPDATA%/laji/memory-ops/*.jsonl` (mens0 audit). */
  loadMemoryOps?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<import("@laji/client-core/shared/memory-ops-log").MemoryOpsLoadResult>;
}) {
  const t = useT();
  const [tab, setTab] = useState<Tab>("runs");
  const [copied, setCopied] = useState(false);
  const [runKey, setRunKey] = useState("root");
  const [stepIdx, setStepIdx] = useState(0);
  const [modelIo, setModelIo] = useState<ModelInteractionsLoadResult | null>(null);
  const [modelIoLoading, setModelIoLoading] = useState(false);
  const [modelIoError, setModelIoError] = useState<string | null>(null);
  const [memoryOps, setMemoryOps] = useState<
    import("@laji/client-core/shared/memory-ops-log").MemoryOpsLoadResult | null
  >(null);

  const baseTimelines = useMemo(
    () => buildInspectorTimelines(run, sessionId, { allRuns: sessionRuns }),
    [run, sessionId, sessionRuns],
  );
  const toModelFallbackFields = useMemo(() => buildToModelRunFallbackFields(run), [run]);
  const runUsage = useMemo(
    () =>
      run?.metrics
        ? {
            inputTokens: run.metrics.inputTokens,
            outputTokens: run.metrics.outputTokens,
            cacheReadTokens: run.metrics.cacheReadTokens,
            wallMs: run.metrics.wallMs,
          }
        : null,
    [run?.metrics],
  );
  const modelIoMerge = useMemo((): ModelInteractionsMergeOptions => {
    const base: ModelInteractionsMergeOptions = { runId: run?.runId, runUsage };
    if (!loadModelInteractions) {
      return { ...base, mergeEnabled: false };
    }
    if (modelIoLoading) {
      return {
        ...base,
        mergeEnabled: true,
        unavailableReason: t("session.inspector.modelIoLoading"),
        fallbackFields: toModelFallbackFields,
      };
    }
    if (modelIoError) {
      return {
        ...base,
        mergeEnabled: true,
        unavailableReason: t("session.inspector.modelIoError", { error: modelIoError }),
        fallbackFields: toModelFallbackFields,
      };
    }
    if (modelIo && !modelIo.available) {
      return {
        ...base,
        mergeEnabled: true,
        unavailableReason: t("session.inspector.modelIoMissing"),
        logPath: modelIo.path,
        fallbackFields: toModelFallbackFields,
      };
    }
    if (modelIo?.available && run?.runId) {
      const forRun = modelIo.records.filter((r) => r.run_id === run.runId);
      if (forRun.length === 0) {
        return {
          ...base,
          mergeEnabled: true,
          runId: run.runId,
          unavailableReason: t("session.inspector.modelIoMissing"),
          logPath: modelIo.path,
          fallbackFields: toModelFallbackFields,
        };
      }
    }
    return {
      ...base,
      mergeEnabled: true,
      records: modelIo?.records ?? [],
    };
  }, [
    loadModelInteractions,
    modelIo,
    modelIoError,
    modelIoLoading,
    run?.runId,
    runUsage,
    t,
    toModelFallbackFields,
  ]);
  const timelines = useMemo(
    () => mergeTimelinesWithModelInteractions(baseTimelines, modelIoMerge),
    [baseTimelines, modelIoMerge],
  );
  const timeline = timelines.find((x) => x.key === runKey) ?? timelines[0]!;
  const sid = sessionId || run?.runId || "";
  const metrics = run?.metrics ?? null;
  const toolCount = run?.items.filter((i) => i.kind === "tool").length ?? metrics?.toolCalls ?? 0;
  const step = timeline.steps[stepIdx] ?? null;

  useEffect(() => {
    setRunKey("root");
    setStepIdx(0);
  }, [run?.runId, sessionId]);

  useEffect(() => {
    if (!loadModelInteractions || !run?.runId || !sid) {
      setModelIo(null);
      setModelIoError(null);
      setModelIoLoading(false);
      return;
    }
    let cancelled = false;
    setModelIoLoading(true);
    setModelIoError(null);
    void loadModelInteractions(sid, run.runId)
      .then((result) => {
        if (cancelled) return;
        setModelIo(result);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setModelIo(null);
        setModelIoError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setModelIoLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadModelInteractions, run?.runId, sid]);

  useEffect(() => {
    if (!loadMemoryOps || !run?.runId || !sid) {
      setMemoryOps(null);
      return;
    }
    let cancelled = false;
    void loadMemoryOps(sid, run.runId)
      .then((result) => {
        if (!cancelled) setMemoryOps(result);
      })
      .catch(() => {
        if (!cancelled) setMemoryOps(null);
      });
    return () => {
      cancelled = true;
    };
  }, [loadMemoryOps, run?.runId, sid]);

  useEffect(() => {
    setStepIdx(0);
  }, [runKey]);

  const selectRun = (key: string) => {
    setRunKey(key);
    setStepIdx(0);
  };

  const onCopyId = () => {
    if (!sid) return;
    void copyText(sid).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1000);
    });
  };

  const cost =
    metrics && metrics.costUsdMicros > 0
      ? `$${(metrics.costUsdMicros / 1_000_000).toFixed(metrics.costUsdMicros >= 10_000 ? 2 : 3)}`
      : "—";

  return (
    <div className="session-inspector">
      <header className="session-inspector-head">
        <div className="session-inspector-head-row">
          <div>
            <h2 className="session-inspector-title">{t("session.inspector.title")}</h2>
            <p className="session-inspector-sid">{sid || t("session.inspector.noSession")}</p>
          </div>
          <div className="session-inspector-actions">
            <button type="button" className="session-inspector-btn" disabled={!sid} onClick={onCopyId}>
              {copied ? t("session.inspector.copied") : t("session.inspector.copyId")}
            </button>
            <button
              type="button"
              className="session-inspector-btn session-inspector-btn-close"
              aria-label={t("context.debug.close")}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>
        <nav className="session-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            className={`session-inspector-tab${tab === "overview" ? " active" : ""}`}
            aria-selected={tab === "overview"}
            onClick={() => setTab("overview")}
          >
            {t("session.inspector.tab.overview")}
          </button>
          <button
            type="button"
            role="tab"
            className={`session-inspector-tab${tab === "runs" ? " active" : ""}`}
            aria-selected={tab === "runs"}
            onClick={() => setTab("runs")}
          >
            {t("session.inspector.tab.runs")}
            <span className="n">{timelines[0]?.pill.stepCount ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            className={`session-inspector-tab${tab === "context" ? " active" : ""}`}
            aria-selected={tab === "context"}
            onClick={() => setTab("context")}
          >
            {t("session.inspector.tab.context")}
          </button>
          <button
            type="button"
            role="tab"
            className={`session-inspector-tab${tab === "storage" ? " active" : ""}`}
            aria-selected={tab === "storage"}
            onClick={() => setTab("storage")}
          >
            {t("session.inspector.tab.storage")}
          </button>
        </nav>
      </header>

      <div className={`session-inspector-body${tab === "runs" ? " is-runs" : ""}`}>
        {tab === "overview" ? (
          <div className="session-inspector-panel">
            {!run ? (
              <p className="session-inspector-empty">{t("session.inspector.noRun")}</p>
            ) : (
              <>
                <div className="session-inspector-stats">
                  <div className="session-inspector-stat">
                    <div className="session-inspector-stat-k">{t("session.inspector.stat.status")}</div>
                    <div className="session-inspector-stat-v">{statusLabel(run.status, t)}</div>
                  </div>
                  <div className="session-inspector-stat">
                    <div className="session-inspector-stat-k">{t("session.inspector.stat.duration")}</div>
                    <div className="session-inspector-stat-v">{formatDuration(runElapsedMs(run))}</div>
                  </div>
                  <div className="session-inspector-stat">
                    <div className="session-inspector-stat-k">{t("session.inspector.stat.tools")}</div>
                    <div className="session-inspector-stat-v">{toolCount}</div>
                  </div>
                  <div className="session-inspector-stat">
                    <div className="session-inspector-stat-k">{t("session.inspector.stat.cost")}</div>
                    <div className="session-inspector-stat-v">{cost}</div>
                  </div>
                </div>
                <dl className="session-inspector-props">
                  <div className="session-inspector-prop">
                    <dt>{t("session.inspector.prop.sessionId")}</dt>
                    <dd className="mono">{sid}</dd>
                  </div>
                  <div className="session-inspector-prop">
                    <dt>{t("session.inspector.prop.runId")}</dt>
                    <dd className="mono">{run.runId}</dd>
                  </div>
                  <div className="session-inspector-prop">
                    <dt>{t("session.inspector.prop.model")}</dt>
                    <dd>{run.modelId || "—"}</dd>
                  </div>
                  <div className="session-inspector-prop">
                    <dt>{t("session.inspector.prop.prompt")}</dt>
                    <dd>{run.prompt || "—"}</dd>
                  </div>
                  <div className="session-inspector-prop">
                    <dt>{t("session.inspector.prop.usage")}</dt>
                    <dd>
                      {metrics
                        ? t("session.inspector.usage", {
                            in: formatTokens(metrics.inputTokens),
                            out: formatTokens(metrics.outputTokens),
                            cache:
                              metrics.cacheReadTokens > 0
                                ? t("session.inspector.usageCache", {
                                    n: formatTokens(metrics.cacheReadTokens),
                                  })
                                : "",
                          })
                        : "—"}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </div>
        ) : null}

        {tab === "runs" ? (
          <div className="session-inspector-panel session-inspector-runs">
            <div className="si-run-pills">
              {timelines.map((tl) => (
                <button
                  key={tl.key}
                  type="button"
                  className={`si-run-pill${tl.pill.role === "child" ? " child" : ""}${tl.key === timeline.key ? " sel" : ""}`}
                  onClick={() => selectRun(tl.key)}
                >
                  <div className="si-rp-top">
                    <span className={`si-rp-role ${tl.pill.role === "root" ? "root" : "child"}`}>
                      {tl.pill.role === "root" ? "ROOT" : "子"}
                    </span>
                    <span className="si-rp-name">{tl.pill.name}</span>
                    <span className={`si-badge ${tl.pill.badge}`}>
                      {tl.pill.badge === "sync"
                        ? "同步"
                        : tl.pill.badge === "async"
                          ? "异步"
                          : tl.pill.statusLabel}
                    </span>
                  </div>
                  <div className="si-rp-meta">
                    <span className="si-rp-id">{shortId(tl.pill.runId)}…</span>
                    <span>{tl.pill.stepCount} 步</span>
                  </div>
                </button>
              ))}
            </div>

            {timeline.steps.length === 0 ? (
              <p className="session-inspector-empty">{t("session.inspector.runsEmpty")}</p>
            ) : (
              <>
                <div className="si-wf-wrap">
                  <WorkflowRail
                    timeline={timeline}
                    stepIdx={stepIdx}
                    onSelect={setStepIdx}
                    onJumpRun={selectRun}
                  />
                </div>

                {step ? (
                  <div className="si-step-detail">
                    <div className="si-step-detail-head">
                      <div className="si-sd-row">
                        <div>
                          <div className="si-sd-title">
                            <span className="si-badge">#{step.n}</span>
                            <StepTitle step={step} />
                          </div>
                          {step.sub ? <div className="si-sd-sub">{step.sub}</div> : null}
                        </div>
                        <div>
                          <div className={`si-sd-st ${step.status}`}>{step.statusText}</div>
                          {step.time ? <div className="si-sd-time">{step.time}</div> : null}
                        </div>
                      </div>
                      <div className="si-step-nav">
                        <button
                          type="button"
                          disabled={stepIdx <= 0}
                          onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
                        >
                          ← 上一步
                        </button>
                        <button
                          type="button"
                          disabled={stepIdx >= timeline.steps.length - 1}
                          onClick={() => setStepIdx((i) => Math.min(timeline.steps.length - 1, i + 1))}
                        >
                          下一步 →
                        </button>
                        {step.jumpRunKey && timelines.some((x) => x.key === step.jumpRunKey) ? (
                          <button type="button" onClick={() => selectRun(step.jumpRunKey!)}>
                            {step.jumpRunKey === "root"
                              ? "← 父 Run"
                              : `打开 ${timelines.find((x) => x.key === step.jumpRunKey)?.pill.name ?? "子 Agent"} →`}
                          </button>
                        ) : null}
                        <span className="si-step-nav-count">
                          {stepIdx + 1} / {timeline.steps.length}
                        </span>
                      </div>
                    </div>
                    <div className="si-step-detail-body">
                      {step.fields.length === 0 ? (
                        <div className="si-tl-field">
                          <div className="si-sd-sub">本步无额外 payload</div>
                        </div>
                      ) : (
                        step.fields.map((f) => (
                          <div key={f.k} className="si-tl-field">
                            <div className="si-tl-field-k">
                              <span>{f.k}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  void copyText(f.v);
                                }}
                              >
                                复制
                              </button>
                            </div>
                            <pre className={f.out ? "out" : ""}>{f.v}</pre>
                          </div>
                        ))
                      )}
                    </div>
                    {(() => {
                      const usageLine = modelReturnUsageLine(step, metrics, t);
                      return usageLine ? <div className="si-step-detail-usage">{usageLine}</div> : null;
                    })()}
                    <div className="si-step-detail-foot">绑定 · {step.bind}</div>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {tab === "context" ? (
          <div className="session-inspector-panel">
            {!run ? (
              <p className="session-inspector-empty">{t("session.inspector.noRun")}</p>
            ) : (
              <ContextPanel
                breakdown={run.contextBreakdown}
                queryRefined={run.queryRefined}
                lastCompaction={run.lastCompaction}
              />
            )}
          </div>
        ) : null}

        {tab === "storage" ? (
          <div className="session-inspector-panel">
            <div className="session-inspector-store">
              <div className="session-inspector-store-top">
                <span className="session-inspector-store-role">SSOT</span>
                <span className="session-inspector-store-badge">SQLite</span>
              </div>
              <code className="session-inspector-store-path">%LOCALAPPDATA%\laji\state.db</code>
              <div className="session-inspector-store-tables">
                <span>runs</span>
                <span>run_events</span>
                <span>run_messages</span>
                <span>workspace_session_summaries</span>
                <span>usage</span>
                <span>checkpoints</span>
              </div>
            </div>
            <div className="session-inspector-store">
              <div className="session-inspector-store-top">
                <span className="session-inspector-store-role">{t("session.inspector.store.audit")}</span>
                <span className="session-inspector-store-badge">JSONL</span>
              </div>
              <code className="session-inspector-store-path">…\laji\audit.jsonl</code>
            </div>
            <div className="session-inspector-store">
              <div className="session-inspector-store-top">
                <span className="session-inspector-store-role">{t("session.inspector.store.modelIo")}</span>
                <span className="session-inspector-store-badge">JSONL</span>
              </div>
              <code className="session-inspector-store-path">
                {modelIo?.path ?? `…\\laji\\model-interactions\\${sid || "<session_id>"}.jsonl`}
              </code>
            </div>
            <div className="session-inspector-store">
              <div className="session-inspector-store-top">
                <span className="session-inspector-store-role">mens0 memory-ops</span>
                <span className="session-inspector-store-badge">JSONL</span>
              </div>
              <code className="session-inspector-store-path">
                {memoryOps?.path ?? `…\\laji\\memory-ops\\${sid || "<session_id>"}.jsonl`}
              </code>
              {memoryOps?.available && memoryOps.records.length > 0 ? (
                <ul className="session-inspector-memory-ops-list">
                  {memoryOps.records.map((r) => (
                    <li key={`${r.seq}-${r.kind}`}>
                      <span className="mono">
                        #{r.seq} {r.kind}
                      </span>{" "}
                      <span className="session-inspector-memory-ops-detail">
                        {JSON.stringify(r.detail)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="session-inspector-empty session-inspector-memory-ops-hint">
                  {loadMemoryOps
                    ? "暂无 memory-ops；确认 [daemon] memory_ops_log 或 LAJI_MEMORY_OPS_LOG=1"
                    : "Host 未接入 loadMemoryOps"}
                </p>
              )}
            </div>
            <div className="session-inspector-store">
              <div className="session-inspector-store-top">
                <span className="session-inspector-store-role">mens0 long-term</span>
                <span className="session-inspector-store-badge">SQLite</span>
              </div>
              <code className="session-inspector-store-path">…\laji\memory\mens0.db</code>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
