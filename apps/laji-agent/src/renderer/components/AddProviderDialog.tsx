// 「添加模型服务商」三步向导：选择服务商 → 填入 API Key → 完成。
//
// 与 docs/prototypes/add-provider-dialog.html 对齐：一次写入该服务商下的全部建议模型，
// 之后对话里的模型选择器按服务商分组展开就能选，不再逐个模型添加。

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { CATALOG_PRESETS, providerPreset, type ProviderPresetId } from "../../shared/providers";
import {
  USER_FACING_PRESET_IDS,
  accountLabel,
  newUserModelsForPreset,
  nextModelAccount,
  type ModelAccount,
  type UserModelEntry,
} from "../../shared/user-models";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { CATALOG_MODELS } from "../shared/model-catalog";
import { providerBrand } from "./provider-brand";

/** 卡片顺序：清单顺序（按模型数降序），自定义网关固定最后。 */
function cardOrder(): ProviderPresetId[] {
  return [...CATALOG_PRESETS.map((p) => p.id), ...USER_FACING_PRESET_IDS.filter((id) => !CATALOG_PRESETS.some((p) => p.id === id))];
}

type Step = "provider" | "key" | "done";

interface Props {
  existing: readonly UserModelEntry[];
  /** 已有的服务商账号（决定新账号的序号与 Key 槽）。 */
  accounts: readonly ModelAccount[];
  onClose(): void;
  onAdded(entries: readonly UserModelEntry[], account: ModelAccount | null): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function AddProviderDialog({ existing, accounts, onClose, onAdded, onNotify }: Props) {
  const t = useT();
  const [step, setStep] = useState<Step>("provider");
  const [presetId, setPresetId] = useState<ProviderPresetId | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [accountName, setAccountName] = useState("");
  const [keyError, setKeyError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");

  const preset = presetId ? providerPreset(presetId) : null;
  // 同一厂商可以加多次（不同 Key 并存）：每次新建一个账号，Key 落在账号自己的槽上。
  const account = presetId ? nextModelAccount(accounts, presetId, { name: accountName, baseUrl }) : null;
  // 非自定义厂商：一次写入该厂商目录里的全部模型（文档全量，如 opencode-go 37 条、
  // OpenRouter 396 条），Composer 直接显示全。自定义网关仍按单条 modelId 添加。
  const fullModelIds =
    presetId && presetId !== "custom" ? (CATALOG_MODELS[presetId] ?? []).map((m) => m.id) : undefined;
  const planned = presetId
    ? newUserModelsForPreset(presetId, {
        modelId,
        baseUrl,
        existing,
        ...(fullModelIds ? { models: fullModelIds } : {}),
        ...(presetId === "custom" || !account ? {} : { account, accounts }),
      })
    : [];
  // 自定义网关：一个模型一个账号，账号 id 就是条目 id。
  const plannedAccount: ModelAccount | null = (() => {
    if (!presetId) return null;
    if (presetId !== "custom") return account;
    const first = planned[0];
    if (!first) return null;
    const name = accountName.trim();
    return { id: first.id, presetId, ...(name !== "" ? { name } : {}) };
  })();

  const shortLabel = (id: ProviderPresetId): string =>
    id === "custom" ? t("settings.model.addProvider.custom") : providerPreset(id).label;

  // 41 家卡片一屏放不下，按名称 / id 过滤。
  const needle = query.trim().toLowerCase();
  const cards = cardOrder().filter((id) => {
    if (needle === "") return true;
    const p = providerPreset(id);
    return p.id.toLowerCase().includes(needle) || p.label.toLowerCase().includes(needle);
  });

  async function submit() {
    if (!preset || !presetId) return;
    const key = apiKey.trim();
    if (preset.requiresApiKey && key === "") {
      setKeyError(true);
      return;
    }
    if (presetId === "custom" && modelId.trim() === "") {
      onNotify("error", t("settings.model.add.needModelId"));
      return;
    }
    if (presetId === "custom" && baseUrl.trim() === "") {
      onNotify("error", t("settings.model.probe.needUrl"));
      return;
    }
    setSaving(true);
    try {
      // Key 存在「账号」槽上：同厂商的两个账号各有自己的 Key，不会互相覆盖。
      const slot = plannedAccount?.id ?? "";
      for (const entry of planned) {
        if (key === "") continue;
        await invoke("secrets:setModelApiKey", {
          modelId: presetId === "custom" ? entry.id : slot,
          apiKey: key,
        });
      }
      onAdded(planned, plannedAccount);
      setStep("done");
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  const stepIndex = step === "provider" ? 0 : step === "key" ? 1 : 2;
  const steps = [
    t("settings.model.addProvider.step.select"),
    t("settings.model.addProvider.step.key"),
    t("settings.model.addProvider.step.done"),
  ];

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={saving ? undefined : onClose}>
      <div className="nd-dialog nd-provider-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-add-model-head">
          <div>
            <h2>{t("settings.model.addProvider.title")}</h2>
            {step === "provider" ? <p className="nd-add-model-sub">{t("settings.model.addProvider.subtitle")}</p> : null}
          </div>
          <button type="button" className="icon-btn" disabled={saving} aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-add-model-body">
          <ol className="nd-provider-steps">
            {steps.map((label, i) => (
              <li key={label} className={`nd-provider-step${i < stepIndex ? " done" : ""}${i === stepIndex ? " active" : ""}`}>
                <span className="nd-provider-step-num" aria-hidden="true">
                  {i < stepIndex ? "✓" : i + 1}
                </span>
                {label}
              </li>
            ))}
          </ol>

          {step === "provider" ? (
            <>
              <input
                className="nd-input nd-provider-search"
                value={query}
                placeholder={t("settings.model.addProvider.search")}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="nd-provider-grid">
                {cards.map((id) => {
                  const active = presetId === id;
                  const label = shortLabel(id);
                  const style = providerBrand(id, label);
                  const count = providerPreset(id).catalogModelCount ?? 0;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`nd-provider-card${active ? " selected" : ""}`}
                      aria-pressed={active}
                      title={count > 0 ? `${label} · ${count}` : label}
                      onClick={() => {
                        setPresetId(id);
                        setKeyError(false);
                      }}
                    >
                      <span className="nd-provider-logo" style={{ background: style.bg }} aria-hidden="true">
                        {style.glyph}
                      </span>
                      <span className="nd-provider-name">{label}</span>
                    </button>
                  );
                })}
              </div>
              {cards.length === 0 ? <p className="nd-provider-empty">{t("settings.model.addProvider.noMatch")}</p> : null}
            </>
          ) : null}

          {step === "key" && preset ? (
            <>
              <div className="nd-add-model-field nd-add-model-endpoint">
                <span>{t("settings.model.endpoint")}</span>
                <code>{baseUrl.trim() || preset.baseUrl || "—"}</code>
              </div>
              {preset.requiresApiKey ? (
                <label className={`nd-add-model-field${keyError ? " nd-provider-field-error" : ""}`}>
                  <span>{t("settings.model.apiKey")}</span>
                  <input
                    className="nd-input"
                    type="password"
                    value={apiKey}
                    autoFocus
                    autoComplete="off"
                    aria-invalid={keyError}
                    placeholder={t("settings.model.apiKey.placeholder", { provider: preset.label })}
                    onChange={(e) => {
                      setKeyError(false);
                      setApiKey(e.target.value);
                    }}
                  />
                  {keyError ? <span className="nd-provider-error-text">{t("settings.model.addProvider.keyRequired")}</span> : null}
                  {preset.keyUrl !== "" ? (
                    <button type="button" className="nd-link-btn" onClick={() => void invoke("shell:openExternal", { url: preset.keyUrl })}>
                      {t("settings.model.apiKey.getKey", { provider: preset.label })}
                    </button>
                  ) : null}
                </label>
              ) : (
                <p className="nd-model-key-env-hint">{t("settings.model.apiKey.localHint")}</p>
              )}
              <label className="nd-add-model-field">
                <span>{t("settings.model.addProvider.nameOptional")}</span>
                <input
                  className="nd-input"
                  value={accountName}
                  placeholder={shortLabel(preset.id)}
                  onChange={(e) => setAccountName(e.target.value)}
                />
              </label>
              <label className="nd-add-model-field">
                <span>{t("settings.model.addProvider.baseUrlOptional")}</span>
                <input
                  className="nd-input"
                  value={baseUrl}
                  placeholder={preset.baseUrl !== "" ? preset.baseUrl : "https://api.example.com/v1"}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </label>
              {presetId === "custom" ? (
                <label className="nd-add-model-field">
                  <span>{t("settings.model.id")}</span>
                  <input
                    className="nd-input"
                    value={modelId}
                    placeholder={t("settings.model.id.placeholderCustom")}
                    onChange={(e) => setModelId(e.target.value)}
                  />
                </label>
              ) : null}
            </>
          ) : null}

          {step === "done" && preset ? (
            <div className="nd-provider-success">
              <div className="nd-provider-success-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 8l3 3 7-7" />
                </svg>
              </div>
              <div className="nd-provider-success-title">
                {t("settings.model.addProvider.addedTitle", {
                  name: plannedAccount ? accountLabel(plannedAccount, [...accounts, plannedAccount]) : shortLabel(preset.id),
                })}
              </div>
            </div>
          ) : null}
        </div>

        <footer className="nd-mcp-dialog-foot nd-add-model-foot">
          {step === "provider" ? (
            <>
              <button type="button" className="nd-auto-btn" onClick={onClose}>
                {t("connectors.form.cancel")}
              </button>
              <button type="button" className="nd-auto-btn primary" disabled={presetId === null} onClick={() => setStep("key")}>
                {t("settings.model.addProvider.next")}
              </button>
            </>
          ) : null}
          {step === "key" ? (
            <>
              <button type="button" className="nd-auto-btn" disabled={saving} onClick={() => setStep("provider")}>
                {t("settings.model.addProvider.back")}
              </button>
              <button type="button" className="nd-auto-btn primary" disabled={saving} onClick={() => void submit()}>
                {saving ? t("connectors.form.saving") : t("settings.model.addProvider.submit")}
              </button>
            </>
          ) : null}
          {step === "done" ? (
            <button type="button" className="nd-auto-btn primary" onClick={onClose}>
              {t("settings.model.addProvider.finish")}
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
