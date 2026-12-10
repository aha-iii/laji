/**
 * 「造梦AI」工作室自己的模型设置。
 *
 * 刻意不复用主 Agent 的设置页：这里的清单来自 `Studio/<specId>/models.json`，key 存在
 * 独立的 secret 槽（槽名 = 这个条目的 profile 名），与主 Agent 的模型互不影响。
 */

import { Fragment, useCallback, useEffect, useState } from "react";

import { PROVIDER_PRESETS, providerPreset, type ProviderPresetId, type WireProvider } from "../../shared/providers";
import {
  DEFAULT_VIDEO_OPTIMIZE,
  VIDEO_OPTIMIZE_CHOICES,
  WORKBENCH_KINDS,
  WORKBENCH_KIND_LABELS,
  newWorkbenchModelId,
  type WorkbenchKind,
  type WorkbenchModelsFile,
  type WorkbenchVideoOptimize,
} from "../../shared/workbench-models";
import { invoke } from "../bridge";
import { providerBrand } from "../components/provider-brand";

interface Props {
  specId: string;
  specName: string;
  onClose(): void;
  /** 选中项变了：父级把它当成这个工作室新会话的模型。 */
  onSelected(modelId: string): void;
}

const EMPTY_WB: WorkbenchModelsFile = { models: [], selected: { text: "", image: "", video: "" } };

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type Step = "kind" | "provider" | "key" | "model" | "done";

/** 向导标签随用途变：生图 / 视频不需要选服务商，直接填模型名。 */
function stepsFor(kind: WorkbenchKind): readonly string[] {
  return kind === "text"
    ? ["选择用途", "选择服务商", "填入 Key", "完成"]
    : ["选择用途", "填写模型", "完成"];
}

/** 卡片顺序：厂商清单顺序，自建网关固定最后（与主 Agent 的「添加服务商」一致）。 */
const CARD_PRESETS = [
  ...PROVIDER_PRESETS.filter((p) => p.id !== "custom"),
  ...PROVIDER_PRESETS.filter((p) => p.id === "custom"),
];

export function StudioSettingsDialog({ specId: _specId, specName, onClose, onSelected }: Props) {
  const [wb, setWb] = useState<WorkbenchModelsFile>(EMPTY_WB);
  /** 清单没读回来之前不能存：会把整份模型池覆盖成空的。 */
  const [loaded, setLoaded] = useState(false);
  const [step, setStep] = useState<Step | null>(null);
  /** 这次要在加的是哪类模型；向导入口第一步选它，决定后面走哪条表单。 */
  const [kind, setKind] = useState<WorkbenchKind>("text");
  const [wbLabel, setWbLabel] = useState("");
  const [wbModel, setWbModel] = useState("");
  const [wbBase, setWbBase] = useState("");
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
  /** 旧配置文件里没有这一块，先给默认值，界面不出现空下拉。 */
  const optimize = wb.video ?? DEFAULT_VIDEO_OPTIMIZE;

  // 40 多家厂商一屏放不下，按 id / 名称过滤。
  const needle = query.trim().toLowerCase();
  const cards = CARD_PRESETS.filter(
    (p) => needle === "" || p.id.toLowerCase().includes(needle) || p.label.toLowerCase().includes(needle),
  );

  useEffect(() => {
    let alive = true;
    void invoke("studio:wbModels", {})
      .then((next) => {
        if (alive) {
          setWb(next);
          setLoaded(true);
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(message(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const saveWb = useCallback(
    async (next: WorkbenchModelsFile): Promise<WorkbenchModelsFile | null> => {
      setBusy(true);
      setError("");
      try {
        const saved = await invoke("studio:wbModels:save", { config: next });
        setWb(saved);
        return saved;
      } catch (e) {
        setError(message(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  /**
   * 视频优化改一项就存一次：就四个下拉，不值得再给一块「保存」按钮。
   * 它只影响本地出片，不影响任何模型条目。
   */
  const setOptimize = async (patch: Partial<WorkbenchVideoOptimize>) => {
    setError("");
    setNote("");
    await saveWb({
      models: wb.models,
      selected: wb.selected,
      video: { ...(wb.video ?? DEFAULT_VIDEO_OPTIMIZE), ...patch },
    });
  };

  const pick = async (id: string) => {
    const target = wb.models.find((m) => m.id === id);
    if (target === undefined) return;
    const saved = await saveWb({ models: wb.models, selected: { ...wb.selected, [target.kind]: id } });
    if (saved) {
      setNote("");
      if (target.kind === "text") onSelected(id);
    }
  };

  const drop = async (id: string) => {
    const selected = { ...wb.selected };
    for (const k of WORKBENCH_KINDS) if (selected[k] === id) selected[k] = "";
    await saveWb({ models: wb.models.filter((m) => m.id !== id), selected });
  };

  const runAdd = async () => {
    // 生图 / 视频：一行就能加 —— 云端只要一个模型名，密钥用全局 OpenRouter key。
    if (kind !== "text") {
      const wire = wbModel.trim();
      if (wire === "") {
        setError("先填模型名（例：bytedance-seed/seedream-4.5）");
        return;
      }
      const entry = {
        id: newWorkbenchModelId(),
        kind,
        label: wbLabel.trim() === "" ? wire : wbLabel.trim(),
        model: wire,
        baseUrl: wbBase.trim(),
      };
      const saved = await saveWb({
        models: [...wb.models, entry],
        selected: { ...wb.selected, [kind]: wb.selected[kind] === "" ? entry.id : wb.selected[kind] },
      });
      if (!saved) return;
      setAdded(`${WORKBENCH_KIND_LABELS[kind]} · ${entry.label}`);
      setStep("done");
      setWbLabel("");
      setWbModel("");
      setWbBase("");
      return;
    }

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
    if (custom && baseUrl.trim() === "") {
      setError("自建服务商要填接口地址");
      return;
    }
    const entry = {
      id: newWorkbenchModelId(),
      kind: "text" as const,
      label: wbLabel.trim() === "" ? `${preset.label} · ${wire}` : wbLabel.trim(),
      model: wire,
      baseUrl: custom ? baseUrl.trim() : preset.baseUrl,
    };
    const saved = await saveWb({
      models: [...wb.models, entry],
      selected: { ...wb.selected, text: wb.selected.text === "" ? entry.id : wb.selected.text },
    });
    if (!saved) return;
    if (apiKey.trim() !== "") {
      try {
        await invoke("secrets:setModelApiKey", { modelId: entry.id, apiKey: apiKey.trim() });
      } catch (e) {
        setError(message(e));
      }
    }
    if (saved.selected.text === entry.id) onSelected(entry.id);
    setAdded(`${WORKBENCH_KIND_LABELS.text} · ${entry.label}`);
    setStep("done");
    setApiKey("");
    setModelId("");
    setBaseUrl("");
    setWbLabel("");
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

  const STEPS = stepsFor(kind);
  const stepIndex =
    step === null || step === "kind"
      ? 0
      : step === "done"
        ? STEPS.length - 1
        : kind === "text"
          ? step === "provider"
            ? 1
            : 2
          : 1;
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
              {wb.models.length === 0 ? (
                <p className="st-modal-empty">还没有模型，加一个才能开始创作。</p>
              ) : (
                WORKBENCH_KINDS.map((k) => {
                  const rows = wb.models.filter((m) => m.kind === k);
                  if (rows.length === 0) return null;
                  return (
                    <Fragment key={k}>
                      <p className="st-model-group">{WORKBENCH_KIND_LABELS[k]}</p>
                      {rows.map((m) => (
                        <div key={m.id} className={`st-model-row ${m.id === wb.selected[k] ? "is-on" : ""}`}>
                          <button
                            type="button"
                            className="st-model-pick"
                            title={m.model}
                            disabled={busy}
                            onClick={() => void pick(m.id)}
                          >
                            <span className="st-model-dot" />
                            <span className="st-model-name">{m.label}</span>
                          </button>
                          {m.builtin === true ? (
                            <span className="st-model-tag">内置</span>
                          ) : (
                            <button
                              type="button"
                              className="st-model-del"
                              title="移除"
                              disabled={busy}
                              onClick={() => void drop(m.id)}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      ))}
                    </Fragment>
                  );
                })
              )}
              <button
                type="button"
                className="st-model-add"
                onClick={() => {
                  setError("");
                  setNote("");
                  setStep("kind");
                }}
              >
                + 添加模型
              </button>
            </div>
            <div className="st-optimize">
              <p className="st-model-group">视频优化</p>
              <p className="st-modal-note">
                只影响本地出片。采样档是最慢的一段：480P 28 秒/步、720P 95 秒/步。
              </p>
              <label className="st-field">
                <span>采样档</span>
                <select
                  className="st-input"
                  value={optimize.sampleRes}
                  disabled={!loaded}
                  onChange={(e) => {
                    void setOptimize({ sampleRes: e.target.value as WorkbenchVideoOptimize["sampleRes"] });
                  }}
                >
                  {VIDEO_OPTIMIZE_CHOICES.sampleRes.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="st-field">
                <span>交付档</span>
                <select
                  className="st-input"
                  value={optimize.deliverRes}
                  disabled={!loaded}
                  onChange={(e) => {
                    void setOptimize({ deliverRes: e.target.value as WorkbenchVideoOptimize["deliverRes"] });
                  }}
                >
                  {VIDEO_OPTIMIZE_CHOICES.deliverRes.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="st-field">
                <span>补帧</span>
                <select
                  className="st-input"
                  value={String(optimize.fpsMultiplier)}
                  disabled={!loaded}
                  onChange={(e) => {
                    void setOptimize({ fpsMultiplier: e.target.value === "1" ? 1 : 2 });
                  }}
                >
                  {VIDEO_OPTIMIZE_CHOICES.fpsMultiplier.map((c) => (
                    <option key={c.value} value={String(c.value)}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="st-field">
                <span>放大方式</span>
                <select
                  className="st-input"
                  value={optimize.upscale}
                  disabled={!loaded}
                  onChange={(e) => {
                    void setOptimize({ upscale: e.target.value as WorkbenchVideoOptimize["upscale"] });
                  }}
                >
                  {VIDEO_OPTIMIZE_CHOICES.upscale.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="st-modal-note">
                实测把 1920×832 交给 RealESRGAN 只比 lanczos 锐 1%，代价是 220 秒/镜——想快就选 lanczos。
              </p>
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

            {step === "kind" ? (
              <div className="st-wiz-body">
                <p className="st-wiz-hint">这条模型拿来干什么？选完再填参数。</p>
                <div className="st-wiz-grid">
                  {WORKBENCH_KINDS.map((k) => (
                    <button
                      key={k}
                      type="button"
                      className={`st-wiz-card${k === kind ? " is-on" : ""}`}
                      aria-pressed={k === kind}
                      onClick={() => {
                        setKind(k);
                        setError("");
                        setNote("");
                      }}
                    >
                      <span className="st-wiz-name">{WORKBENCH_KIND_LABELS[k]}</span>
                      <span className="st-wiz-sub">
                        {k === "text" ? "写剧本、拆镜、改台词" : k === "image" ? "分镜图、定妆照" : "成片镜头"}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {step === "model" ? (
              <div className="st-wiz-body">
                <label className="st-field">
                  <span>模型名（provider 的 slug）</span>
                  <input
                    className="st-input"
                    value={wbModel}
                    autoFocus
                    placeholder={kind === "image" ? "bytedance-seed/seedream-4.5" : "alibaba/wan-2.5"}
                    onChange={(e) => setWbModel(e.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>显示名（可不填）</span>
                  <input
                    className="st-input"
                    value={wbLabel}
                    placeholder="下拉里看到的名字"
                    onChange={(e) => setWbLabel(e.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>端点（不填走 OpenRouter）</span>
                  <input
                    className="st-input"
                    value={wbBase}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => setWbBase(e.target.value)}
                  />
                </label>
                {error !== "" ? <p className="st-modal-err">{error}</p> : null}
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
              {step === "kind" ? (
                <>
                  <span className="st-foot-spacer" />
                  <button type="button" className="st-btn" onClick={() => setStep(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="st-btn is-primary"
                    onClick={() => {
                      setError("");
                      setNote("");
                      setStep(kind === "text" ? "provider" : "model");
                    }}
                  >
                    下一步
                  </button>
                </>
              ) : null}
              {step === "model" ? (
                <>
                  <span className="st-foot-spacer" />
                  <button type="button" className="st-btn" onClick={() => setStep("kind")}>
                    返回
                  </button>
                  <button type="button" className="st-btn is-primary" disabled={busy} onClick={() => void runAdd()}>
                    添加
                  </button>
                </>
              ) : null}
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
                  <button type="button" className="st-btn" onClick={() => setStep("kind")}>
                    返回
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
