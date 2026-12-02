// 编辑一个「服务商账号」：显示名、Base URL、重填 API Key。
// 账号是 Key 的归属单位，所以这里改的 Key 只影响这一个账号，同厂商的其他账号不受影响。

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { providerPreset } from "../../shared/providers";
import type { ModelAccount } from "../../shared/user-models";
import { useT } from "../i18n";

interface Props {
  row: ModelAccount;
  label: string;
  modelCount: number;
  onClose(): void;
  onSave(patch: { name: string; baseUrl: string; apiKey: string }): void;
}

export function EditProviderDialog({ row, label, modelCount, onClose, onSave }: Props) {
  const t = useT();
  const preset = providerPreset(row.presetId);
  const [name, setName] = useState(row.name ?? "");
  const [baseUrl, setBaseUrl] = useState(row.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div className="nd-dialog nd-provider-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-add-model-head">
          <div>
            <h2>{t("settings.model.provider.editTitle")}</h2>
            <p className="nd-add-model-sub">
              {t("settings.model.provider.editSub", { vendor: label, n: String(modelCount) })}
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-add-model-body">
          <label className="nd-add-model-field">
            <span>{t("settings.model.provider.name")}</span>
            <input
              className="nd-input"
              value={name}
              autoFocus
              placeholder={t("settings.model.provider.namePlaceholder", { vendor: preset.label })}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="nd-add-model-field">
            <span>{t("settings.model.provider.baseUrl")}</span>
            <input
              className="nd-input"
              value={baseUrl}
              placeholder={preset.baseUrl !== "" ? preset.baseUrl : "https://api.example.com/v1"}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
            <span className="nd-model-key-env-hint">{t("settings.model.provider.baseUrlHint")}</span>
          </label>

          {preset.requiresApiKey ? (
            <label className="nd-add-model-field">
              <span>{t("settings.model.provider.apiKey")}</span>
              <input
                className="nd-input"
                type="password"
                value={apiKey}
                autoComplete="off"
                placeholder={t("settings.model.provider.apiKeyKeep")}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
          ) : null}
        </div>

        <footer className="nd-mcp-dialog-foot nd-add-model-foot">
          <button type="button" className="nd-auto-btn" onClick={onClose}>
            {t("connectors.form.cancel")}
          </button>
          <button
            type="button"
            className="nd-auto-btn primary"
            onClick={() => {
              onSave({ name, baseUrl, apiKey });
              onClose();
            }}
          >
            {t("settings.model.save")}
          </button>
        </footer>
      </div>
    </div>
  );
}
