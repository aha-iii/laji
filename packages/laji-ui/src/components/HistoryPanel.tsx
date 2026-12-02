import type { CheckpointEntry, HistoryRun } from "@laji/client-core/shared/model";
import { formatTime, modeKey, shortId, statusKey } from "../format";
import { useI18n } from "../i18n";
import type { CheckpointsView } from "../state";
import { Icon } from "./Icon";

interface Props {
  runs: HistoryRun[] | null;
  currentParent: string | null;
  /** Per run: undefined = collapsed, null = loading, object = loaded (or failed). */
  checkpoints: Record<string, CheckpointsView | null>;
  onClose(): void;
  onRefresh(): void;
  onReplay(runId: string): void;
  onContinue(runId: string): void;
  onToggleCheckpoints(runId: string, open: boolean): void;
  onRestore(runId: string, checkpointId: string): void;
}

export function HistoryPanel({ runs, currentParent, checkpoints, onClose, onRefresh, onReplay, onContinue, onToggleCheckpoints, onRestore }: Props) {
  const { t } = useI18n();
  return (
    <section className="history" aria-label={t("history.aria")}>
      <div className="history-head">
        <span>{t("history.title")}</span>
        <span className="spacer" />
        <button className="icon-btn" title={t("history.refresh")} onClick={onRefresh}>
          <Icon name="refresh" />
        </button>
        <button className="icon-btn" title={t("history.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {runs === null ? (
        <div className="history-empty">{t("history.loading")}</div>
      ) : runs.length === 0 ? (
        <div className="history-empty">{t("history.empty")}</div>
      ) : (
        <ul className="history-list">
          {runs.map((r) => {
            const terminal = r.status === "completed" || r.status === "failed" || r.status === "cancelled";
            const cps = checkpoints[r.runId];
            const open = r.runId in checkpoints;
            return (
              <li key={r.runId} className={`history-item ${r.runId === currentParent ? "current" : ""}`}>
                <div className="history-row">
                  <button className="history-main" title={`${r.runId}\n${r.prompt}`} onClick={() => onReplay(r.runId)}>
                    <span className={`status-pill status-${r.status}`}>{t(statusKey(r.status))}</span>
                    <span className="history-prompt">{r.prompt.replace(/\s+/g, " ")}</span>
                    <span className="history-meta">
                      {formatTime(r.createdAtMs)} · {shortId(r.runId)}
                      {r.parentRunId ? ` · ↳ ${shortId(r.parentRunId)}` : ""}
                      {r.subagent ? (
                        <>
                          {" · "}
                          <span className="badge">{t("history.subagent")}</span>
                        </>
                      ) : null}
                      {r.mode ? (
                        <>
                          {" · "}
                          <span className={`mode-pill mode-${r.mode}`}>{t(modeKey(r.mode))}</span>
                        </>
                      ) : null}
                      {r.modelId ? ` · ${r.modelId}` : ""}
                    </span>
                  </button>
                  <button
                    className="link-btn"
                    title={t(open ? "history.checkpoints.hide.title" : "history.checkpoints.show.title")}
                    disabled={!terminal}
                    aria-expanded={open}
                    onClick={() => onToggleCheckpoints(r.runId, !open)}
                  >
                    <Icon name="history" size={11} /> {t(open ? "history.checkpoints.hide" : "history.checkpoints.show")}
                  </button>
                  <button className="link-btn" title={t("history.continue.title")} disabled={!terminal} onClick={() => onContinue(r.runId)}>
                    {t("history.continue")}
                  </button>
                </div>
                {open && <CheckpointList runId={r.runId} view={cps} onRestore={onRestore} />}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function CheckpointList({ runId, view, onRestore }: { runId: string; view: CheckpointsView | null | undefined; onRestore: Props["onRestore"] }) {
  const { t, tn } = useI18n();
  if (view === null || view === undefined) {
    return <div className="checkpoint-list muted">{t("checkpoint.loading")}</div>;
  }
  if (view.error) {
    return (
      <div className="checkpoint-list error-text">
        <Icon name="warning" size={11} /> {view.error}
      </div>
    );
  }
  if (view.entries.length === 0) {
    return <div className="checkpoint-list muted">{t("checkpoint.empty")}</div>;
  }
  return (
    <ul className="checkpoint-list">
      {view.entries.map((c: CheckpointEntry) => {
        const undo = c.label.startsWith("undo:");
        return (
          <li key={c.checkpointId} className="checkpoint-item">
            <span className={`change-kind ${undo ? "change-renamed" : "change-created"}`} title={t(undo ? "checkpoint.undo.title" : "checkpoint.start.title")}>
              {undo ? "U" : "S"}
            </span>
            <span className="checkpoint-label" title={`${c.checkpointId}\n${c.label}`}>
              {c.label || shortId(c.checkpointId)}
            </span>
            <span className="history-meta">
              {formatTime(c.createdAtMs)} · {tn("checkpoint.files", c.fileCount)} · {shortId(c.checkpointId)}
            </span>
            <span className="spacer" />
            <button
              className="btn btn-secondary btn-sm"
              title={t(c.fileCount === 0 ? "checkpoint.restore.empty.title" : "checkpoint.restore.title")}
              onClick={() => onRestore(runId, c.checkpointId)}
            >
              <Icon name="history" size={11} /> {t("checkpoint.restore")}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
