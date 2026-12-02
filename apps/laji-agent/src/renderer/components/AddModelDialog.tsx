// Modal: add or edit a local model profile (provider, model id, optional API key).

import { useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import {
  USER_FACING_PRESET_IDS,
  displayLabelForEntry,
  newUserModelFromPreset,
  updateUserModelEntry,
  withModelName,
  type UserModelEntry,
} from "../../shared/user-models";
import {
  providerPreset,
  type ProviderPresetId,
  type WireProvider,
} from "../../shared/providers";
import { getLocale, invoke } from "../bridge";
import { translate, useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { ModelIdField } from "./ModelIdField";
import { confirmDialog } from "./confirmBus";

/** Shown in edit mode when a key is stored; never sent to main or compared to real secrets. */
const SAVED_API_KEY_MASK = "••••••••••••••••";

/** Label the entry shows when no custom name is set. */
function namePlaceholderFor(entry: UserModelEntry): string {
  return displayLabelForEntry({ ...entry, name: undefined });
}

/** Ask before writing a new model onto an id that already exists (keeps its stored API key). */
async function confirmProfileIdReuse(existingLabel: string): Promise<boolean> {
  return confirmDialog({
    title: translate(getLocale(), "settings.model.duplicate.title"),
    message: translate(getLocale(), "settings.model.duplicateConfirm", { name: existingLabel }),
    confirmLabel: translate(getLocale(), "common.confirm"),
    danger: true,
  });
}

interface Props {
  mode?: "add" | "edit";
  initial?: UserModelEntry;
  /** Profile ids the dialog would create, for the duplicate check (see `newUserModelFromPreset`). */
  existingIds: readonly string[];
  /** Labels those ids would end up with, so only duplicates with identical labels are reported. */
  idPreviews?: Readonly<Record<string, string>>;
  busy: boolean;
  onClose(): void;
  onSaved(entry: UserModelEntry): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function AddModelDialog({
  mode = "add",
  initial,
  existingIds,
  idPreviews,
  busy,
  onClose,
  onSaved,
  onNotify,
}: Props) {
  const t = useT();
  const editing = mode === "edit" && initial != null;

  const [presetId, setPresetId] = useState<ProviderPresetId>(() => initial?.presetId ?? "groq");
  const [modelId, setModelId] = useState(() => initial?.modelId ?? "");
  const [modelName, setModelName] = useState(() => initial?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(() => initial?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [keyFieldTouched, setKeyFieldTouched] = useState(false);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setPresetId(initial?.presetId ?? "groq");
    setModelId(initial?.modelId ?? "");
    setModelName(initial?.name ?? "");
    setBaseUrl(initial?.baseUrl ?? "");
    setKeyFieldTouched(false);
    setHasStoredKey(false);
    setApiKey("");

    if (!editing || !initial) return;

    let cancelled = false;
    void invoke("secrets:modelKeyStatus", { modelIds: [initial.id] })
      .then((status) => {
        if (cancelled) return;
        const present = Boolean(status[initial.id]);
        setHasStoredKey(present);
        setApiKey(present ? SAVED_API_KEY_MASK : "");
      })
      .catch(() => {
        if (!cancelled) {
          setHasStoredKey(false);
          setApiKey("");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [initial, mode, editing]);

  const preset = providerPreset(presetId);
  const custom = presetId === "custom";
  const blocked = busy || probing || saving;

  const idsForDuplicateCheck = useMemo(() => {
    if (!editing || !initial) return existingIds;
    return existingIds.filter((id) => id !== initial.id);
  }, [existingIds, editing, initial]);

  /** Changing the id without changing the label is a real collision; a custom name makes it a new model. */
  const duplicateBlocker = useMemo(() => {
    if (!idsForDuplicateCheck.includes(newUserModelFromPreset(presetId, modelId).id)) return "none" as const;
    if (!editing || !initial) return "hard" as const;
    const label = modelName.trim() || `${preset.label} / ${modelId.trim() || preset.defaultModelId}`;
    return label === displayLabelForEntry(initial) ? ("hard" as const) : ("soft" as const);
  }, [presetId, modelId, modelName, idsForDuplicateCheck, preset, editing, initial]);

  const runProbe = async () => {
    const wireBaseUrl = custom ? baseUrl.trim() : preset.baseUrl;
    const resolvedModelId = modelId.trim() || preset.defaultModelId;
    if (wireBaseUrl === "") {
      onNotify("error", t("settings.model.probe.needUrl"));
      return;
    }
    const probeKey = apiKey === SAVED_API_KEY_MASK ? "" : apiKey.trim();
    if (preset.requiresApiKey && probeKey === "" && !(editing && initial && hasStoredKey)) {
      onNotify("error", t("settings.model.probe.needKey"));
      return;
    }

    setProbing(true);
    try {
      const wireProvider = (
        custom ? (wireBaseUrl.includes("anthropic.com") ? "anthropic" : "openai_compatible") : preset.provider
      ) as WireProvider;
      const result = await invoke("model:probe", {
        request: {
          provider: wireProvider,
          baseUrl: wireBaseUrl,
          apiKey: probeKey,
          modelId: resolvedModelId,
          secretModelId: editing && initial && probeKey === "" ? initial.id : undefined,
        },
      });
      if (result.ok) {
        const listed =
          result.modelListed === true
            ? t("settings.model.probe.okListed", { model: resolvedModelId })
            : result.modelListed === false
              ? t("settings.model.probe.okNotListed", { model: resolvedModelId })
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

  const submit = async () => {
    const resolvedModelId = modelId.trim() || preset.defaultModelId;
    if (resolvedModelId === "") {
      onNotify("error", t("settings.model.add.needModelId"));
      return;
    }

    let entry: UserModelEntry;
    if (editing && initial) {
      entry = updateUserModelEntry(initial, presetId, resolvedModelId, baseUrl);
    } else {
      entry = newUserModelFromPreset(presetId, resolvedModelId);
      if (custom) entry.baseUrl = baseUrl.trim();
    }
    entry = withModelName(entry, modelName);

    const duplicateId = idsForDuplicateCheck.includes(entry.id);
    if (duplicateId && duplicateBlocker === "hard") {
      onNotify("error", t("settings.model.add.duplicate"));
      return;
    }
    if (duplicateId && !(await confirmProfileIdReuse(idPreviews?.[entry.id] ?? t("settings.model.duplicateLabelHint")))) return;

    setSaving(true);
    try {
      const keyTarget = editing && initial ? initial.id : entry.id;
      const keyInput = apiKey.trim();
      const isMask = keyInput === SAVED_API_KEY_MASK;
      if (keyInput !== "" && !isMask) {
        await invoke("secrets:setModelApiKey", { modelId: keyTarget, apiKey: keyInput });
      } else if (editing && keyFieldTouched && keyInput === "" && hasStoredKey) {
        await invoke("secrets:setModelApiKey", { modelId: keyTarget, apiKey: "" });
      }
      onSaved(entry);
      onNotify("info", editing ? t("settings.model.edit.done") : t("settings.model.add.done"));
      onClose();
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={blocked ? undefined : onClose}>
      <div className="nd-dialog nd-add-model-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-add-model-head">
          <h2>{editing ? t("settings.model.editTitle") : t("settings.model.addTitle")}</h2>
          <button type="button" className="icon-btn" disabled={blocked} aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-add-model-body">
          <label className="nd-add-model-field">
            <span>{t("settings.model.name")}</span>
            <input
              className="nd-input"
              value={modelName}
              disabled={blocked}
              maxLength={40}
              placeholder={editing && initial ? namePlaceholderFor(initial) : ""}
              onChange={(e) => setModelName(e.target.value)}
            />
          </label>

          <label className="nd-add-model-field">
            <span>{t("settings.model.preset")}</span>
            <select
              className="nd-select"
              value={presetId}
              disabled={blocked}
              onChange={(e) => {
                setPresetId(e.target.value as ProviderPresetId);
                if (!editing) setModelId("");
              }}
            >
              {USER_FACING_PRESET_IDS.map((id) => (
                <option key={id} value={id}>
                  {providerPreset(id).label}
                </option>
              ))}
            </select>
          </label>

          <ModelIdField
            presetId={presetId}
            preset={preset}
            value={modelId}
            onChange={setModelId}
            disabled={blocked}
            variant={editing ? "edit" : "add"}
          />

          {custom ? (
            <label className="nd-add-model-field">
              <span>{t("settings.model.baseUrl")}</span>
              <input
                className="nd-input"
                value={baseUrl}
                disabled={blocked}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>
          ) : (
            <div className="nd-add-model-field nd-add-model-endpoint">
              <span>{t("settings.model.endpoint")}</span>
              <code>{preset.baseUrl}</code>
            </div>
          )}

          <label className="nd-add-model-field">
            <span>{t("settings.model.apiKey")}</span>
            <input
              className="nd-input"
              type="password"
              value={apiKey}
              disabled={blocked}
              onFocus={() => {
                if (apiKey === SAVED_API_KEY_MASK) {
                  setApiKey("");
                  setKeyFieldTouched(true);
                }
              }}
              onChange={(e) => {
                setKeyFieldTouched(true);
                setApiKey(e.target.value);
              }}
              autoComplete="off"
              placeholder={
                editing && !hasStoredKey
                  ? t("settings.model.apiKey.placeholderEdit")
                  : t("settings.model.apiKey.placeholder", { provider: preset.label })
              }
            />
          </label>
        </div>

        <footer className="nd-mcp-dialog-foot nd-add-model-foot">
          <button type="button" className="nd-auto-btn" disabled={blocked} onClick={() => void runProbe()}>
            <Icon name="refresh" size={14} />
            {probing ? t("settings.model.probe.running") : t("settings.model.probe")}
          </button>
          <span className="spacer" />
          <button type="button" className="nd-auto-btn" disabled={blocked} onClick={onClose}>
            {t("connectors.form.cancel")}
          </button>
          <button type="button" className="nd-auto-btn primary" disabled={blocked} onClick={() => void submit()}>
            {saving ? t("connectors.form.saving") : editing ? t("settings.model.save") : t("settings.model.add")}
          </button>
        </footer>
      </div>
    </div>
  );
}
