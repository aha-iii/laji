// Settings → Model: daemon catalog + user-added profiles; add via modal.

import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { settingsBuiltinModels, shippedBuiltinProfileNames } from "@laji/client-core/shared/builtin-models";
import type { DaemonModelCatalog } from "@laji/client-core/shared/protocol";

import type { DesktopSettings } from "../../shared/settings";
import { displayLabelForEntry, type UserModelEntry } from "../../shared/user-models";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { AddModelDialog } from "./AddModelDialog";

interface Props {
  embedded: boolean;
  draft: DesktopSettings;
  onPatch(p: Partial<DesktopSettings>): void;
  onSave(override?: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string): void;
}

type ModelDialogState = null | { mode: "add" } | { mode: "edit"; entry: UserModelEntry };

export function ModelSection({ embedded, draft, onPatch, onSave, onNotify }: Props) {
  const t = useT();
  const [catalog, setCatalog] = useState<DaemonModelCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ModelDialogState>(null);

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

  const userModelIds = useMemo(() => new Set(draft.models.map((m) => m.id)), [draft.models]);
  const shippedBuiltinIds = useMemo(() => shippedBuiltinProfileNames(), []);

  const builtinModels = useMemo(
    () => settingsBuiltinModels(catalog, userModelIds),
    [catalog, userModelIds],
  );

  const addedModels = useMemo(
    () => draft.models.filter((m) => !shippedBuiltinIds.has(m.id)),
    [draft.models, shippedBuiltinIds],
  );
  const disabledDaemon = useMemo(() => new Set(draft.disabledDaemonProfiles), [draft.disabledDaemonProfiles]);

  const isDaemonEnabled = (name: string) => !disabledDaemon.has(name);

  const toggleDaemon = (name: string, enabled: boolean) => {
    const next = new Set(draft.disabledDaemonProfiles);
    if (enabled) next.delete(name);
    else next.add(name);
    onPatch({ disabledDaemonProfiles: [...next] });
  };

  const toggleAdded = (id: string, enabled: boolean) => {
    onPatch({
      models: draft.models.map((m) => (m.id === id ? { ...m, enabled } : m)),
    });
  };

  const removeAdded = (entry: UserModelEntry) => {
    const label = displayLabelForEntry(entry);
    if (!window.confirm(t("settings.model.removeConfirm", { name: label }))) return;
    const models = draft.models.filter((m) => m.id !== entry.id);
    onPatch({ models });
    onSave({ models });
    void invoke("secrets:setModelApiKey", { modelId: entry.id, apiKey: "" }).catch(() => undefined);
    onNotify("info", t("settings.model.removed"));
    void refresh();
  };

  const onModelAdded = (entry: UserModelEntry) => {
    const models = [...draft.models, entry];
    onPatch({ models });
    onSave({ models });
    void refresh();
  };

  const onModelUpdated = (entry: UserModelEntry) => {
    const models = draft.models.map((m) => (m.id === entry.id ? entry : m));
    onPatch({ models });
    onSave({ models });
    void refresh();
  };

  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!embedded) {
      setToolbarSlot(null);
      return;
    }
    setToolbarSlot(document.getElementById("nd-settings-model-toolbar"));
  }, [embedded]);

  const hasModels = builtinModels.length > 0 || addedModels.length > 0;

  const toolbar = (
    <div className="nd-model-section-actions">
      <button type="button" className="nd-auto-btn" disabled={loading} onClick={() => void refresh()}>
        <Icon name="refresh" size={14} />
        {t("settings.model.refresh")}
      </button>
      <button type="button" className="nd-auto-btn primary" onClick={() => setDialog({ mode: "add" })}>
        <Icon name="plus" size={14} />
        {t("settings.model.add")}
      </button>
    </div>
  );

  const switchControl = (checked: boolean, onChange: (next: boolean) => void, title: string) => (
    <label className="nd-switch sm" title={title}>
      <input type="checkbox" checked={checked} aria-label={t("settings.model.toggle")} onChange={(e) => onChange(e.target.checked)} />
      <span className="nd-switch-track" />
    </label>
  );

  return (
    <section className={`nd-settings-block nd-model-section ${embedded ? "embedded" : ""}`}>
      <div className={`nd-model-section-head ${embedded ? "embedded" : ""}`}>
        {!embedded ? <h3>{t("settings.model.title")}</h3> : null}
        {embedded && toolbarSlot ? createPortal(toolbar, toolbarSlot) : embedded ? null : toolbar}
      </div>

      {loading ? <p className="muted nd-model-loading">{t("settings.model.loading")}</p> : null}
      {error ? <p className="nd-settings-error">{error}</p> : null}

      {!loading && !error ? (
        !hasModels ? (
          <p className="muted">{t("settings.model.emptyCatalog")}</p>
        ) : (
          <>
            <div className="nd-model-group">
              <h4>{t("settings.model.cloudGroup")}</h4>
              <ul className="nd-model-cards">
                {builtinModels.map((p) => {
                  const enabled = isDaemonEnabled(p.name);
                  const title = `${p.label} / ${p.modelId}`;
                  return (
                    <li key={`daemon:${p.name}`} className="nd-model-card">
                      <div className="nd-model-card-main">
                        <span className="nd-model-card-name">{title}</span>
                        <span className="nd-model-card-meta">
                          {p.provider}/{p.modelId}
                        </span>
                      </div>
                      <div className="nd-model-card-ops">
                        {switchControl(
                          enabled,
                          (next) => toggleDaemon(p.name, next),
                          enabled ? t("settings.model.disable") : t("settings.model.enable"),
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="nd-model-group">
              <h4>{t("settings.model.localGroup")}</h4>
              {addedModels.length > 0 ? (
                <ul className="nd-model-cards">
                  {addedModels.map((m) => (
                    <li key={`added:${m.id}`} className="nd-model-card">
                      <div className="nd-model-card-main">
                        <span className="nd-model-card-name">{displayLabelForEntry(m)}</span>
                        <span className="nd-model-card-meta">{m.id}</span>
                      </div>
                      <div className="nd-model-card-ops">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={t("settings.model.edit")}
                          title={t("settings.model.edit")}
                          onClick={() => setDialog({ mode: "edit", entry: m })}
                        >
                          <Icon name="pencil" size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm danger"
                          aria-label={t("settings.model.remove")}
                          title={t("settings.model.remove")}
                          onClick={() => removeAdded(m)}
                        >
                          <Icon name="x" size={12} />
                        </button>
                        {switchControl(
                          m.enabled,
                          (next) => toggleAdded(m.id, next),
                          m.enabled ? t("settings.model.disable") : t("settings.model.enable"),
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted nd-model-custom-empty">{t("settings.model.customEmpty")}</p>
              )}
            </div>
          </>
        )
      ) : null}

      {dialog?.mode === "add" ? (
        <AddModelDialog
          mode="add"
          existingIds={addedModels.map((m) => m.id)}
          busy={false}
          onClose={() => setDialog(null)}
          onSaved={onModelAdded}
          onNotify={onNotify}
        />
      ) : null}
      {dialog?.mode === "edit" ? (
        <AddModelDialog
          mode="edit"
          initial={dialog.entry}
          existingIds={addedModels.map((m) => m.id)}
          busy={false}
          onClose={() => setDialog(null)}
          onSaved={onModelUpdated}
          onNotify={onNotify}
        />
      ) : null}
    </section>
  );
}
