// Model settings: list configured models with enable/disable; add model with API key.

import { useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SecretStatus } from "../../shared/desktop-messages";
import {
  USER_FACING_PRESET_IDS,
  displayLabelForEntry,
  newUserModelFromPreset,
  type UserModelEntry,
} from "../../shared/user-models";
import {
  providerPreset,
  type ProviderPresetId,
  type WireProvider,
} from "../../shared/providers";
import type { DesktopSettings } from "../../shared/settings";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { ModelIdField } from "./ModelIdField";
import type { MessageKey } from "../i18n";

interface Props {
  draft: DesktopSettings;
  embedded: boolean;
  secretStatus: SecretStatus | null;
  modelKeyStatus: Record<string, boolean>;
  onPatch(p: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string): void;
  onRefreshKeyStatus(): void;
}

export function ModelSettingsSection({
  draft,
  embedded,
  secretStatus,
  modelKeyStatus,
  onPatch,
  onNotify,
  onRefreshKeyStatus,
}: Props) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [addPresetId, setAddPresetId] = useState<ProviderPresetId>("groq");
  const [addModelId, setAddModelId] = useState("");
  const [addBaseUrl, setAddBaseUrl] = useState("");
  const [addApiKey, setAddApiKey] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);

  const addPreset = providerPreset(addPresetId);
  const customAdd = addPresetId === "custom";

  const toggleModel = (id: string, enabled: boolean) => {
    onPatch({
      models: draft.models.map((m) => (m.id === id ? { ...m, enabled } : m)),
    });
  };

  const removeModel = (id: string) => {
    onPatch({ models: draft.models.filter((m) => m.id !== id) });
    void invoke("secrets:setModelApiKey", { modelId: id, apiKey: "" }).then(onRefreshKeyStatus);
  };

  const models = useMemo(() => draft.models, [draft.models]);

  const runAdd = async () => {
    const preset = providerPreset(addPresetId);
    const modelId = addModelId.trim() || preset.defaultModelId;
    if (modelId === "") {
      onNotify("error", t("settings.model.add.needModelId"));
      return;
    }
    if (preset.requiresApiKey && addApiKey.trim() === "") {
      onNotify("error", t("settings.model.probe.needKey"));
      return;
    }
    const entry = newUserModelFromPreset(addPresetId, modelId);
    if (customAdd) {
      entry.baseUrl = addBaseUrl.trim();
    }
    if (draft.models.some((m) => m.id === entry.id)) {
      onNotify("error", t("settings.model.add.duplicate"));
      return;
    }
    setSaving(true);
    try {
      if (addApiKey.trim() !== "") {
        await invoke("secrets:setModelApiKey", { modelId: entry.id, apiKey: addApiKey.trim() });
      }
      onPatch({ models: [...draft.models, entry] });
      onRefreshKeyStatus();
      setAdding(false);
      setAddModelId("");
      setAddApiKey("");
      setAddBaseUrl("");
      onNotify("info", t("settings.model.add.done"));
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const runProbe = async () => {
    const preset = providerPreset(addPresetId);
    const baseUrl = customAdd ? addBaseUrl.trim() : preset.baseUrl;
    const modelId = addModelId.trim() || preset.defaultModelId;
    if (baseUrl === "") {
      onNotify("error", t("settings.model.probe.needUrl"));
      return;
    }
    if (preset.requiresApiKey && addApiKey.trim() === "") {
      onNotify("error", t("settings.model.probe.needKey"));
      return;
    }
    setProbing(true);
    try {
      const wireProvider = (customAdd ? (baseUrl.includes("anthropic.com") ? "anthropic" : "openai_compatible") : preset.provider) as WireProvider;
      const result = await invoke("model:probe", {
        request: { provider: wireProvider, baseUrl, apiKey: addApiKey.trim(), modelId },
      });
      if (result.ok) {
        const listed =
          result.modelListed === true
            ? t("settings.model.probe.okListed", { model: modelId })
            : result.modelListed === false
              ? t("settings.model.probe.okNotListed", { model: modelId })
              : t("settings.model.probe.ok");
        onNotify("info", t("settings.model.probe.success", { ms: result.latencyMs, detail: listed }));
      } else {
        onNotify("error", t(`settings.model.probe.${result.reason}` as MessageKey, { detail: result.detail }));
      }
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  return (
    <section className="nd-model-settings">
      {!embedded ? <h3>{t("settings.section.model")}</h3> : null}

      <p className="nd-model-hint">{t("settings.model.autoHint")}</p>

      <div className="nd-model-block">
        <div className="nd-model-block-head">
          <span>{t("settings.model.title")}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(true)}>
            <Icon name="plus" size={12} /> {t("settings.model.add")}
          </button>
        </div>

        {models.length === 0 ? (
          <p className="nd-model-empty">{t("settings.model.presets.empty")}</p>
        ) : (
          <ul className="nd-model-list">
            {models.map((m) => (
              <ModelRow
                key={m.id}
                entry={m}
                hasKey={modelKeyStatus[m.id] === true || (!providerPreset(m.presetId).requiresApiKey && m.enabled)}
                onToggle={(enabled) => toggleModel(m.id, enabled)}
                onRemove={() => removeModel(m.id)}
              />
            ))}
          </ul>
        )}

        {adding ? (
          <div className="nd-model-add-form">
            <label className="nd-model-field nd-model-field-wide">
              <span>{t("settings.model.preset")}</span>
              <select className="nd-select" value={addPresetId} onChange={(e) => {
                setAddPresetId(e.target.value as ProviderPresetId);
                setAddModelId("");
              }}>
                {USER_FACING_PRESET_IDS.map((id) => (
                  <option key={id} value={id}>
                    {providerPreset(id).label}
                  </option>
                ))}
              </select>
            </label>
            <ModelIdField
              presetId={addPresetId}
              preset={addPreset}
              value={addModelId}
              onChange={setAddModelId}
              disabled={probing || saving}
              fieldClassName="nd-model-field"
            />
            {customAdd ? (
              <label className="nd-model-field nd-model-field-wide">
                <span>{t("settings.model.baseUrl")}</span>
                <input className="nd-input" value={addBaseUrl} placeholder="https://api.example.com/v1" onChange={(e) => setAddBaseUrl(e.target.value)} />
              </label>
            ) : null}
            {addPreset.requiresApiKey ? (
              <>
                {addPreset.keyUrl !== "" ? (
                  <p className="nd-model-key-hint">
                    <button type="button" className="nd-link-btn" onClick={() => void invoke("shell:openExternal", { url: addPreset.keyUrl })}>
                      {t("settings.model.apiKey.getKey", { provider: addPreset.label })}
                    </button>
                  </p>
                ) : null}
                <label className="nd-model-field nd-model-field-wide">
                  <span>{t("settings.model.apiKey")}</span>
                  <input
                    className="nd-input"
                    type="password"
                    value={addApiKey}
                    placeholder={t("settings.model.apiKey.placeholder", { provider: addPreset.label })}
                    onChange={(e) => setAddApiKey(e.target.value)}
                  />
                </label>
              </>
            ) : (
              <p className="nd-model-key-env-hint">{t("settings.model.apiKey.localHint")}</p>
            )}
            <div className="nd-model-add-actions">
              <button type="button" className="btn btn-secondary btn-sm" disabled={probing} onClick={() => void runProbe()}>
                <Icon name="refresh" size={11} /> {probing ? t("settings.model.probe.running") : t("settings.model.probe")}
              </button>
              <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={() => void runAdd()}>
                {t("settings.model.add")}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>
                {t("connectors.form.cancel")}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {secretStatus && !secretStatus.encryptionAvailable ? (
        <p className="nd-model-key-env-hint warn">{t("settings.model.apiKey.noEncryption")}</p>
      ) : null}
    </section>
  );
}

function ModelRow({
  entry,
  hasKey,
  onToggle,
  onRemove,
}: {
  entry: UserModelEntry;
  hasKey: boolean;
  onToggle(enabled: boolean): void;
  onRemove(): void;
}) {
  const t = useT();
  const preset = providerPreset(entry.presetId);
  const needsKey = preset.requiresApiKey;
  return (
    <li className="nd-model-list-row">
      <div className="nd-model-list-main">
        <span className="nd-model-list-name">{displayLabelForEntry(entry)}</span>
        {needsKey ? (
          <span className={`nd-status-pill sm ${hasKey ? "online" : "pending"}`}>
            {hasKey ? t("settings.model.key.ok") : t("settings.model.key.missing")}
          </span>
        ) : null}
      </div>
      <div className="nd-model-list-ops">
        <button type="button" className="btn btn-ghost btn-sm danger" aria-label={t("settings.model.remove")} onClick={onRemove}>
          <Icon name="x" size={12} />
        </button>
        <label className="nd-switch sm" title={entry.enabled ? t("settings.model.disable") : t("settings.model.enable")}>
          <input type="checkbox" checked={entry.enabled} aria-label={t("settings.model.toggle")} onChange={(e) => onToggle(e.target.checked)} />
          <span className="nd-switch-track" />
        </label>
      </div>
    </li>
  );
}
