/**
 * 「造梦AI」工作室自己的模型设置。
 *
 * 刻意不复用主 Agent 的设置页：这里的清单来自 `Studio/<specId>/models.json`，key 存在
 * 独立的 secret 槽（槽名 = 这个条目的 profile 名），与主 Agent 的模型互不影响。
 */

import { useCallback, useEffect, useState } from "react";

import { PROVIDER_PRESETS, providerPreset, type ProviderPresetId, type WireProvider } from "../../shared/providers";
import { newStudioModelId, type StudioModelConfig } from "../../shared/studio-models";
import { newUserModelFromPreset, type UserModelEntry } from "../../shared/user-models";
import { invoke } from "../bridge";
import { providerBrand } from "../components/provider-brand";

interface Props {
  specId: string;
  specName: string;
  onClose(): void;
  /** 选中项变了：父级把它当成这个工作室新会话的模型。 */
  onSelected(modelId: string): void;
}

const EMPTY: StudioModelConfig = { models: [], selected: "" };

function entryLabel(entry: UserModelEntry): string {
  const named = entry.name?.trim();
  if (named) return named;
  return `${providerPreset(entry.presetId).label} · ${entry.modelId}`;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type Step = "provider" | "key" | "done";

const STEPS = ["选择服务商", "填入 Key", "完成"] as const;

/** 卡片顺序：厂商清单顺序，自建网关固定最后（与主 Agent 的「添加服务商」一致）。 */
const CARD_PRESETS = [
  ...PROVIDER_PRESETS.filter((p) => p.id !== "custom"),
  ...PROVIDER_PRESETS.filter((p) => p.id === "custom"),
];

export function StudioSettingsDialog({ specId, specName, onClose, onSelected }: Props) {
  const [config, setConfig] = useState<StudioModelConfig>(EMPTY);
  const [step, setStep] = useState<Step | null>(null);
  const [presetId, setPresetId] = useState<ProviderPresetId>("");
  const [query, setQuery] = useState("");
  const [added, setAdded] = useState("");
  const [modelId, setModelId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const preset = providerPreset(presetId);
  const custom = presetId === "custom";

  // 40 多家厂商一屏放不下，按 id / 名称过滤。
  const needle = query.trim().toLowerCase();
  const cards = CARD_PRESETS.filter(
    (p) => needle === "" || p.id.toLowerCase().includes(needle) || p.label.toLowerCase().includes(needle),
  );

  useEffect(() => {
    let alive = true;
    void invoke("studio:models", { specId })
      .then((next) => {
        if (alive) setConfig(next);
      })
      .catch((e: unknown) => {
        if (alive) setError(message(e));
      });
    return () => {
      alive = false;
    };
  }, [specId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = useCallback(
    async (next: StudioModelConfig): Promise<StudioModelConfig | null> => {
      setBusy(true);
      setError("");
      try {
        const saved = await invoke("studio:models:save", { specId, config: next });
        setConfig(saved);
        return saved;
      } catch (e) {
        setError(message(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [specId],
  );

  const select = async (id: string) => {
    const saved = await save({ ...config, selected: id });
    if (saved) {
      setNote("");
      onSelected(id);
    }
  };

  const remove = async (id: string) => {
    const saved = await save({
      models: config.models.filter((m) => m.id !== id),
      selected: config.selected === id ? "" : config.selected,
    });
    if (saved && saved.selected === "") setNote("");
  };

  const runAdd = async () => {
    if (presetId === "") {
      setError("先选服务商");
      return;
    }
    const wire = modelId.trim() || preset.defaultModelId;
    if (wire === "") {
      setError("先填模型 ID");
      return;
    }
    if (preset.requiresApiKey && apiKey.trim() === "") {
      setError("这个服务商需要 API Key");
      return;
    }
    const entry = newUserModelFromPreset(presetId, wire, { id: newStudioModelId(specId) });
    if (custom) entry.baseUrl = baseUrl.trim();
    const saved = await save({
      models: [...config.models, entry],
      selected: config.selected === "" ? entry.id : config.selected,
    });
    if (!saved) return;
    if (apiKey.trim() !== "") {
      try {
        await invoke("secrets:setModelApiKey", { modelId: entry.id, apiKey: apiKey.trim() });
      } catch (e) {
        setError(message(e));
        return;
      }
    }
    if (config.selected === "") onSelected(entry.id);
    setAdded(entryLabel(entry));
    setStep("done");
    setApiKey("");
    setModelId("");
    setBaseUrl("");
    setNote("");
  };

  const runProbe = async () => {
    if (presetId === "") {
      setError("先选服务商");
      return;
    }
    const wire = modelId.trim() || preset.defaultModelId;
    const url = custom ? baseUrl.trim() : preset.baseUrl;
    if (custom && url === "") {
      setError("自建服务商要填接口地址");
      return;
    }
    if (preset.requiresApiKey && apiKey.trim() === "") {
      setError("测试连接要先填 API Key");
      return;
    }
    setProbing(true);
    setError("");
    setNote("");
    try {
      const wireProvider = (custom
        ? url.includes("anthropic.com")
          ? "anthropic"
          : "openai_compatible"
        : preset.provider) as WireProvider;
      const result = await invoke("model:probe", {
        request: { provider: wireProvider, baseUrl: url, apiKey: apiKey.trim(), modelId: wire },
      });
      setNote(result.ok ? `连接正常 · ${result.latencyMs}ms` : `连不上：${result.reason}`);
    } catch (e) {
      setError(message(e));
    } finally {
      setProbing(false);
    }
  };

  const stepIndex = step === "provider" ? 0 : step === "key" ? 1 : 2;
  const brand = providerBrand(presetId, preset.label);

  return (
    <div className="st-modal-back" onMouseDown={onClose}>
      <div
        className={`st-modal${step === null ? "" : " is-wizard"}`}
        role="dialog"
        aria-modal="true"
        aria-label={`${specName} 模型设置`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="st-modal-head">
          <div className="st-modal-title">
            <span>{step === null ? "模型" : "添加模型"}</span>
            {step === "provider" ? (
              <p className="st-modal-sub">选一家服务商，填入 API Key 就能开始创作。</p>
            ) : null}
          </div>
          <button type="button" className="st-modal-x" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </header>

        {step === null ? (
          <>
            <div className="st-model-list">
              {config.models.length === 0 ? (
                <p className="st-modal-empty">还没有模型，加一个才能开始创作。</p>
              ) : (
                config.models.map((entry) => (
                  <div
                    key={entry.id}
                    className={`st-model-row ${entry.id === config.selected ? "is-on" : ""}`}
                  >
                    <button
                      type="button"
                      className="st-model-pick"
                      title={entry.modelId}
                      disabled={busy}
                      onClick={() => void select(entry.id)}
                    >
                      <span className="st-model-dot" />
                      <span className="st-model-name">{entryLabel(entry)}</span>
                    </button>
                    <button
                      type="button"
                      className="st-model-del"
                      title="移除"
                      disabled={busy}
                      onClick={() => void remove(entry.id)}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
              <button
                type="button"
                className="st-model-add"
                onClick={() => {
                  setError("");
                  setNote("");
                  setStep("provider");
                }}
              >
                + 添加模型
              </button>
            </div>
            {error !== "" ? <p className="st-modal-err">{error}</p> : null}
            {note !== "" ? <p className="st-modal-note">{note}</p> : null}
          </>
        ) : (
          <>
            <ol className="st-wiz-steps">
              {STEPS.map((label, i) => (
                <li
                  key={label}
                  className={`st-wiz-step${i < stepIndex ? " is-done" : ""}${i === stepIndex ? " is-on" : ""}`}
                >
                  <span className="st-wiz-num" aria-hidden="true">
                    {i < stepIndex ? "✓" : i + 1}
                  </span>
                  {label}
                </li>
              ))}
            </ol>

            {step === "provider" ? (
              <div className="st-wiz-body">
                <input
                  className="st-input st-wiz-search"
                  value={query}
                  placeholder="搜索服务商"
                  autoFocus
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="st-wiz-grid">
                  {cards.map((p) => {
                    const style = providerBrand(p.id, p.label);
                    const on = p.id === presetId;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`st-wiz-card${on ? " is-on" : ""}`}
                        aria-pressed={on}
                        title={p.label}
                        onClick={() => {
                          setPresetId(p.id);
                          setModelId("");
                          setError("");
                        }}
                      >
                        <span className="st-wiz-logo" style={{ background: style.bg }} aria-hidden="true">
                          {style.glyph}
                        </span>
                        <span className="st-wiz-name">{p.label}</span>
                      </button>
                    );
                  })}
                </div>
                {cards.length === 0 ? <p className="st-wiz-empty">没有匹配的服务商</p> : null}
              </div>
            ) : null}

            {step === "key" ? (
              <div className="st-wiz-body">
                <div className="st-wiz-pick">
                  <span className="st-wiz-logo" style={{ background: brand.bg }} aria-hidden="true">
                    {brand.glyph}
                  </span>
                  <span className="st-wiz-pick-name">{preset.label}</span>
                </div>
                <label className="st-field">
                  <span>模型 ID</span>
                  <input
                    className="st-input"
                    value={modelId}
                    placeholder={preset.defaultModelId || "model-id"}
                    onChange={(e) => setModelId(e.target.value)}
                  />
                </label>
                {custom ? (
                  <label className="st-field">
                    <span>接口地址</span>
                    <input
                      className="st-input"
                      value={baseUrl}
                      placeholder="https://api.example.com/v1"
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  </label>
                ) : null}
                <label className="st-field">
                  <span>API Key</span>
                  <input
                    className="st-input"
                    type="password"
                    value={apiKey}
                    placeholder={preset.requiresApiKey ? "sk-…" : "这个服务商不需要"}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                </label>
                {error !== "" ? <p className="st-modal-err">{error}</p> : null}
                {note !== "" ? <p className="st-modal-note">{note}</p> : null}
              </div>
            ) : null}

            {step === "done" ? (
              <div className="st-wiz-body st-wiz-done">
                <span className="st-wiz-ok" aria-hidden="true">
                  ✓
                </span>
                <p className="st-wiz-ok-title">已添加</p>
                <p className="st-wiz-ok-desc">{added}</p>
              </div>
            ) : null}

            <footer className="st-modal-foot">
              {step === "key" ? (
                <>
                  <button
                    type="button"
                    className="st-btn is-ghost"
                    disabled={probing || busy}
                    onClick={() => void runProbe()}
                  >
                    {probing ? "测试中…" : "测试连接"}
                  </button>
                  <span className="st-foot-spacer" />
                  <button type="button" className="st-btn" onClick={() => setStep("provider")}>
                    返回
                  </button>
                  <button type="button" className="st-btn is-primary" disabled={busy} onClick={() => void runAdd()}>
                    添加
                  </button>
                </>
              ) : null}
              {step === "provider" ? (
                <>
                  <span className="st-foot-spacer" />
                  <button type="button" className="st-btn" onClick={() => setStep(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="st-btn is-primary"
                    disabled={presetId === ""}
                    onClick={() => {
                      setError("");
                      setNote("");
                      setStep("key");
                    }}
                  >
                    下一步
                  </button>
                </>
              ) : null}
              {step === "done" ? (
                <>
                  <span className="st-foot-spacer" />
                  <button
                    type="button"
                    className="st-btn is-primary"
                    onClick={() => {
                      setStep(null);
                      setPresetId("");
                      setQuery("");
                    }}
                  >
                    完成
                  </button>
                </>
              ) : null}
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
