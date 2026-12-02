// Read-only model catalog for Settings: profiles come from lajid (SyncPlan
// from control-api). Admins configure models in Agent Console, not in Desktop.

import { useCallback, useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { HIDDEN_DAEMON_PROFILES } from "@laji/client-core/shared/models";
import type { DaemonModelCatalog } from "@laji/client-core/shared/protocol";
import { invoke } from "../bridge";
import { useT } from "../i18n";

const DEFAULT_CONSOLE_URL = "http://127.0.0.1:5188";

interface Props {
  embedded: boolean;
  onNotify(level: "info" | "error", message: string): void;
}

export function ModelCatalogSection({ embedded, onNotify }: Props) {
  const t = useT();
  const [catalog, setCatalog] = useState<DaemonModelCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const consoleUrl = (import.meta.env.VITE_NERVE_CONSOLE_URL as string | undefined)?.trim() || DEFAULT_CONSOLE_URL;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setCatalog(await invoke("models:catalog", {}));
    } catch (e) {
      setCatalog(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const visible =
    catalog?.profiles.filter((p) => !HIDDEN_DAEMON_PROFILES.has(p.name)) ?? [];

  const openConsole = () => {
    void invoke("shell:openExternal", { url: consoleUrl }).catch(() => {
      onNotify("error", t("settings.model.consoleOpenFailed"));
    });
  };

  return (
    <section className={`nd-settings-block ${embedded ? "embedded" : ""}`}>
      <h3>{t("settings.model.title")}</h3>
      <p className="nd-model-hint">{t("settings.model.cloudHint")}</p>

      {loading ? <p className="muted">{t("settings.model.loading")}</p> : null}
      {error ? <p className="nd-settings-error">{error}</p> : null}

      {!loading && !error ? (
        visible.length === 0 ? (
          <p className="muted">{t("settings.model.emptyCatalog")}</p>
        ) : (
          <ul className="nd-model-list nd-model-list-readonly">
            {visible.map((p) => (
              <li key={p.name} className="nd-model-list-row">
                <span className="nd-model-list-name">{p.name}</span>
                <span className="muted nd-model-list-meta">
                  {p.provider}/{p.modelId}
                </span>
              </li>
            ))}
          </ul>
        )
      ) : null}

      <div className="nd-settings-actions">
        <button type="button" className="ant-btn" onClick={() => void refresh()} disabled={loading}>
          <Icon name="refresh" size={14} />
          {t("settings.model.refresh")}
        </button>
        <button type="button" className="ant-btn ant-btn-primary" onClick={openConsole}>
          {t("settings.model.openConsole")}
        </button>
      </div>
    </section>
  );
}
