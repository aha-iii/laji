// Source Control sidebar — VS Code Primary Side Bar SCM view (git status list).

import { useCallback, useEffect, useState } from "react";

import { useWorkbenchHost } from "../host";

interface GitStatusView {
  isRepo: boolean;
  branch: string | null;
  changes: Array<{ path: string; status: string }>;
}

function statusLabel(code: string): string {
  const x = code.trim();
  if (x === "??") return "U";
  if (x === "A" || code.startsWith("A")) return "A";
  if (x === "D" || code.startsWith("D")) return "D";
  if (x === "M" || code.includes("M")) return "M";
  if (x === "R") return "R";
  return x.slice(0, 1) || "?";
}

function statusClass(code: string): string {
  const x = code.trim();
  if (x === "??") return "scm-u";
  if (x.startsWith("A")) return "scm-a";
  if (x.startsWith("D")) return "scm-d";
  return "scm-m";
}

export function ScmTab(props: { workspaceKey: string; onOpenFile(path: string): void; onError(message: string): void }) {
  const { invoke, t } = useWorkbenchHost();
  const [view, setView] = useState<GitStatusView | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const status = (await invoke("git:status", {})) as GitStatusView;
      setView(status);
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [invoke, props]);

  useEffect(() => {
    void refresh();
  }, [refresh, props.workspaceKey]);

  if (loading && !view) {
    return (
      <div className="ed-scm-loading">
        <span className="spinner" aria-hidden="true" />
      </div>
    );
  }

  if (!view?.isRepo) {
    return (
      <div className="ed-scm-empty">
        <p className="muted">{t("scm.notRepo")}</p>
      </div>
    );
  }

  return (
    <div className="ed-scm">
      <div className="ed-scm-head">
        <span className="ed-scm-branch" title={view.branch ?? undefined}>
          {view.branch ? t("scm.branch", { name: view.branch }) : t("scm.noBranch")}
        </span>
        <button type="button" className="icon-btn" title={t("scm.refresh")} onClick={() => void refresh()}>
          ↻
        </button>
      </div>
      {view.changes.length === 0 ? (
        <p className="ed-scm-clean muted">{t("scm.clean")}</p>
      ) : (
        <ul className="ed-scm-list">
          {view.changes.map((c) => (
            <li key={`${c.status}:${c.path}`}>
              <button type="button" className="ed-scm-row" onClick={() => props.onOpenFile(c.path)}>
                <span className={`ed-scm-badge ${statusClass(c.status)}`}>{statusLabel(c.status)}</span>
                <span className="ed-scm-path">{c.path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
