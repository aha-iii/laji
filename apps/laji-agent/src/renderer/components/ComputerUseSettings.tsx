import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { DEFAULT_SETTINGS, type DesktopSettings } from "../../shared/settings";
import { invoke } from "../bridge";
import { DesktopPermissionsCard } from "./DesktopPermissionsCard";

interface CuModelItem {
  id: string;
  name: string;
  provider: string;
  model_id: string;
  base_url: string;
  api_key: string;
  supports_vision: boolean;
}

interface CuModelsState {
  path: string;
  planner: string;
  decide: string;
  ground: string;
  models: CuModelItem[];
}

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  onNotify?(level: "info" | "error", message: string): void;
}

type AskPolicy = DesktopSettings["computerUseAskPolicy"];

interface ApprovalItem {
  key: string;
  decision: "always" | "denied";
}

const APP_LABEL_MAP: Record<string, string> = {
  "com.tencent.weworkmac": "企业微信",
  wxwork: "企业微信",
  "com.tencent.xinwechat": "微信",
  wechat: "微信",
  "com.google.chrome": "Google Chrome",
  "google chrome": "Google Chrome",
  chrome: "Google Chrome",
  "com.microsoft.edgemac": "Microsoft Edge",
  "com.apple.safari": "Safari",
  "com.apple.textedit": "文本编辑器",
  "com.apple.finder": "访达",
  "com.tinyspeck.slackmacgap": "Slack",
  "com.electron.lark": "飞书",
  "com.alibaba.dingtalkmac": "钉钉",
  "com.t3tools.t3code": "T3 Code",
};

function friendlyName(key: string): string {
  const lower = key.trim().toLowerCase();
  if (APP_LABEL_MAP[lower]) return APP_LABEL_MAP[lower]!;
  if (/^[a-z0-9-]+\.[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(key)) {
    const seg = key.split(".").pop() ?? key;
    return APP_LABEL_MAP[seg.toLowerCase()] ?? seg;
  }
  return key;
}

function Switch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        flex: "none",
        width: 38,
        height: 22,
        borderRadius: 999,
        border: "none",
        padding: 2,
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: checked ? "flex-end" : "flex-start",
        background: checked
          ? "var(--ui-accent, #0a84ff)"
          : "color-mix(in srgb, var(--ui-fg, #888) 18%, transparent)",
        transition: "background 0.16s ease",
      }}
    >
      <span
        style={{
          width: 18,
          height: 18,
          borderRadius: "50%",
          background: "#fff",
          boxShadow: "0 1px 3px rgba(0,0,0,0.22)",
        }}
      />
    </button>
  );
}

const hairline: React.CSSProperties = {
  borderBottom: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.22)) 65%, transparent)",
};

const sectionHeading: React.CSSProperties = {
  fontSize: 13.5,
  fontWeight: 600,
  paddingBottom: 10,
  ...hairline,
};

const rowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 16,
  padding: "14px 0",
  ...hairline,
};

const iconTileStyle = (tint: string, bg: string): React.CSSProperties => ({
  width: 32,
  height: 32,
  borderRadius: 8,
  background: bg,
  color: tint,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flex: "none",
});

function CuPicker({
  value,
  options,
  disabled,
  fullWidth,
  onChange,
}: {
  value: string;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
  fullWidth?: boolean;
  onChange(next: string): void;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-cu-picker]")) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div
      data-cu-picker=""
      style={{
        position: "relative",
        width: fullWidth ? "100%" : 220,
        flex: fullWidth ? undefined : "none",
      }}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="nd-input"
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: disabled ? "default" : "pointer",
          textAlign: "left",
          fontSize: 12.5,
          padding: "6px 10px",
          opacity: disabled ? 0.5 : 1,
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {current?.label ?? value}
        </span>
        <span style={{ display: "inline-flex", transform: open ? "rotate(-90deg)" : "rotate(90deg)", transition: "transform 0.14s ease", opacity: 0.65 }}>
          <Icon name="chevron" size={12} />
        </span>
      </button>
      {open ? (
        <div
          role="listbox"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 1200,
            borderRadius: 9,
            padding: 4,
            background: "var(--laji-surface-elevated, var(--laji-surface, #1f1f22))",
            border: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.35)) 90%, transparent)",
            boxShadow: "0 10px 28px rgba(0,0,0,0.35)",
            maxHeight: 220,
            overflowY: "auto",
          }}
        >
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "6px 9px",
                  borderRadius: 6,
                  border: "none",
                  background: active
                    ? "color-mix(in srgb, var(--ui-accent, #0a84ff) 18%, transparent)"
                    : "transparent",
                  color: "inherit",
                  fontSize: 12.5,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {opt.label}
                </span>
                {active ? <Icon name="check" size={12} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

const PROVIDER_OPTIONS = [
  { value: "openai_compatible", label: "OpenAI Compatible" },
  { value: "qwen_realtime", label: "Qwen Realtime (WebSocket)" },
  { value: "openrouter_realtime", label: "OpenRouter Realtime (Gemini Live)" },
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google" },
];

export function ComputerUseSettings({ draft, onCommit, onNotify }: Props) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showAddCuModel, setShowAddCuModel] = useState(false);
  const [cuModels, setCuModels] = useState<CuModelsState>({
    path: "",
    planner: "",
    decide: "",
    ground: "",
    models: [],
  });
  const [newName, setNewName] = useState("");
  const [newProvider, setNewProvider] = useState("openai_compatible");
  const [newBaseUrl, setNewBaseUrl] = useState("http://127.0.0.1:8000/v1");
  const [newModelId, setNewModelId] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [savingCuModels, setSavingCuModels] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [approvalsLoaded, setApprovalsLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await invoke("desktop:cuModelsLoad", {});
        if (alive && res) {
          setCuModels({
            path: res.path ?? "",
            planner: res.planner ?? "",
            decide: res.decide ?? "",
            ground: res.ground ?? "",
            models: Array.isArray(res.models) ? res.models : [],
          });
        }
      } catch {
        // Older host without this IPC.
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const persistCuModels = async (next: Pick<CuModelsState, "planner" | "decide" | "ground" | "models">) => {
    setSavingCuModels(true);
    try {
      const saved = await invoke("desktop:cuModelsSave", next);
      setCuModels({
        path: saved.path ?? cuModels.path,
        planner: saved.planner,
        decide: saved.decide,
        ground: saved.ground,
        models: saved.models,
      });
    } catch (e) {
      onNotify?.("error", `保存 CU 模型配置失败：${String(e)}`);
    } finally {
      setSavingCuModels(false);
    }
  };

  const handleAddCuModel = async () => {
    const modelId = newModelId.trim();
    if (!modelId) {
      onNotify?.("error", "请填写 Model ID");
      return;
    }
    const baseUrl = newBaseUrl.trim();
    const id = `cu-${modelId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || Date.now()}`;
    if (cuModels.models.some((m) => m.id === id)) {
      onNotify?.("error", `已存在同名 CU 模型：${modelId}`);
      return;
    }
    const item: CuModelItem = {
      id,
      name: newName.trim() || modelId,
      provider: newProvider.trim() || "openai_compatible",
      model_id: modelId,
      base_url: baseUrl,
      api_key: newApiKey.trim(),
      supports_vision: true,
    };
    const nextModels = [...cuModels.models, item];
    await persistCuModels({
      planner: cuModels.planner,
      decide: cuModels.decide,
      ground: cuModels.ground,
      models: nextModels,
    });
    setNewName("");
    setNewModelId("");
    setNewApiKey("");
    setShowAddCuModel(false);
    onNotify?.("info", `已添加到 CU 独立配置：${item.name}`);
  };

  const handleRemoveCuModel = async (id: string) => {
    const nextModels = cuModels.models.filter((m) => m.id !== id);
    await persistCuModels({
      planner: cuModels.planner === id ? "" : cuModels.planner,
      decide: cuModels.decide === id ? "" : cuModels.decide,
      ground: cuModels.ground === id ? "" : cuModels.ground,
      models: nextModels,
    });
  };

  const selectStyle: React.CSSProperties = {
    maxWidth: 260,
    minWidth: 180,
    padding: "5px 10px",
    borderRadius: 7,
    border: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.3)) 95%, transparent)",
    background: "transparent",
    color: "inherit",
    fontSize: 12.5,
  };

  const enabled = draft.computerUseEnabled ?? true;
  const askPolicy: AskPolicy = draft.computerUseAskPolicy ?? "per_app";
  const timeoutMins = Math.max(1, Math.min(120, Math.round((draft.computerUseTimeoutSecs ?? 300) / 60)));

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await invoke("desktop:cuApprovalsList", {});
        if (alive && Array.isArray(list)) setApprovals(list);
      } catch {
        // Older host without this IPC.
      } finally {
        if (alive) setApprovalsLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const handleRemoveApp = async (key: string) => {
    try {
      const next = await invoke("desktop:cuApprovalsRemove", { key });
      if (Array.isArray(next)) setApprovals(next);
    } catch {
      // ignore
    }
  };

  const handleToggleApp = async (key: string, allow: boolean) => {
    try {
      const next = await invoke("desktop:cuApprovalsSet", {
        key,
        decision: allow ? "always" : "denied",
      });
      if (Array.isArray(next)) setApprovals(next);
    } catch {
      // ignore
    }
  };

  const handleClearApps = async () => {
    try {
      const next = await invoke("desktop:cuApprovalsClear", {});
      if (Array.isArray(next)) setApprovals(next);
    } catch {
      // ignore
    }
  };

  const resetDefaults = () => {
    onCommit({
      computerUseEnabled: DEFAULT_SETTINGS.computerUseEnabled,
      computerUseAskPolicy: DEFAULT_SETTINGS.computerUseAskPolicy,
      computerUseTakeoverOnInput: DEFAULT_SETTINGS.computerUseTakeoverOnInput,
      computerUseConfirmSensitive: DEFAULT_SETTINGS.computerUseConfirmSensitive,
      computerUseShowGlow: DEFAULT_SETTINGS.computerUseShowGlow,
      computerUseShowRipple: DEFAULT_SETTINGS.computerUseShowRipple,
      computerUseShowControlBar: DEFAULT_SETTINGS.computerUseShowControlBar,
      computerUseTimeoutSecs: DEFAULT_SETTINGS.computerUseTimeoutSecs,
      computerUseMaxRounds: DEFAULT_SETTINGS.computerUseMaxRounds,
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 28, paddingBottom: 16 }}>
      {/* Short calm intro matching clean desktop settings style */}
      <div style={{ fontSize: 13, opacity: 0.62, marginTop: -12 }}>
        管理 Laji 如何使用你电脑上的其他应用程序
      </div>

      {/* 1. Master switch right at the top */}
      <div style={{ ...rowStyle, paddingTop: 4 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
          <span
            style={iconTileStyle(
              "#2563eb",
              "linear-gradient(135deg, rgba(56,189,248,0.18), rgba(129,140,248,0.22))",
            )}
          >
            <Icon name="monitor" size={17} />
          </span>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>启用电脑操作</div>
            <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
              允许 Laji 查看屏幕并操作你电脑上的应用
            </div>
          </div>
        </div>
        <Switch checked={enabled} onChange={(v) => onCommit({ computerUseEnabled: v })} />
      </div>

      {/* Everything below dims when master switch is off */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 28,
          opacity: enabled ? 1 : 0.42,
          pointerEvents: enabled ? "auto" : "none",
          transition: "opacity 0.15s ease",
        }}
      >
        {/* 2. Always-allowed apps — flat hairline section */}
        <div>
          <div
            style={{
              ...sectionHeading,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span>已授权的应用</span>
            {approvals.length > 0 ? (
              <button
                type="button"
                onClick={() => void handleClearApps()}
                style={{
                  border: "none",
                  background: "none",
                  padding: 0,
                  fontSize: 12,
                  fontWeight: 400,
                  color: "inherit",
                  opacity: 0.56,
                  cursor: "pointer",
                }}
              >
                清空全部
              </button>
            ) : null}
          </div>

          {approvalsLoaded && approvals.length === 0 ? (
            <div style={{ padding: "24px 0", textAlign: "center", fontSize: 13, opacity: 0.5 }}>
              暂无
            </div>
          ) : (
            <div>
              {approvals.map((entry) => {
                const isAllowed = entry.decision === "always";
                return (
                  <div key={entry.key} style={rowStyle}>
                    <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                      <span
                        style={iconTileStyle(
                          isAllowed ? "#10b981" : "#ef4444",
                          isAllowed ? "rgba(16,185,129,0.12)" : "rgba(239,68,68,0.12)",
                        )}
                      >
                        <Icon name="monitor" size={16} />
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13.5, fontWeight: 500 }}>{friendlyName(entry.key)}</div>
                        <div style={{ fontSize: 12, opacity: 0.55 }}>
                          {isAllowed ? "已允许直接操作" : "已拒绝操作"}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 12, flex: "none" }}>
                      <Switch
                        checked={isAllowed}
                        onChange={(v) => void handleToggleApp(entry.key, v)}
                      />
                      <button
                        type="button"
                        onClick={() => void handleRemoveApp(entry.key)}
                        style={{
                          padding: "4px 10px",
                          borderRadius: 999,
                          border: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.3)) 90%, transparent)",
                          background: "color-mix(in srgb, var(--ui-fg, #888) 4%, transparent)",
                          color: "inherit",
                          fontSize: 12,
                          cursor: "pointer",
                          flex: "none",
                        }}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 3. 安全与接管 */}
          <div>
            <div style={sectionHeading}>安全与接管</div>

            <div style={{ padding: "14px 0", ...hairline }}>
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>操作前确认方式</div>
                <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
                  决定准备操作桌面应用时，是否在时间线卡片里先征求同意
                </div>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  gap: 10,
                }}
              >
                {([
                  { id: "always_ask" as AskPolicy, title: "每次使用前询问", desc: "每轮开始前都在卡片里确认" },
                  { id: "per_app" as AskPolicy, title: "首次操作应用时询问", desc: "每个应用确认一次，可点总是允许" },
                  { id: "allow_all" as AskPolicy, title: "直接执行，不询问", desc: "免前置授权，仅拦截敏感操作" },
                ]).map((item) => {
                  const active = item.id === askPolicy;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onCommit({ computerUseAskPolicy: item.id })}
                      style={{
                        textAlign: "left",
                        padding: "12px 13px",
                        borderRadius: 12,
                        cursor: "pointer",
                        border: active
                          ? "1.5px solid var(--ui-accent, #0a84ff)"
                          : "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.28)) 90%, transparent)",
                        background: active
                          ? "color-mix(in srgb, var(--ui-accent, #0a84ff) 7%, transparent)"
                          : "color-mix(in srgb, var(--ui-fg, #888) 2%, transparent)",
                        color: "inherit",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        transition: "border-color 0.15s ease, background 0.15s ease",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          width: "100%",
                        }}
                      >
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>{item.title}</span>
                        <span
                          aria-hidden
                          style={{
                            flex: "none",
                            width: 15,
                            height: 15,
                            borderRadius: "50%",
                            border: active
                              ? "1.5px solid var(--ui-accent, #0a84ff)"
                              : "1.5px solid color-mix(in srgb, var(--ui-fg, #888) 32%, transparent)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          {active ? (
                            <span
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: "50%",
                                background: "var(--ui-accent, #0a84ff)",
                              }}
                            />
                          ) : null}
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, lineHeight: 1.4, opacity: 0.6 }}>
                        {item.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>敏感操作前始终确认</div>
                <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
                  发送、支付、删除或提交前停下来确认
                </div>
              </div>
              <Switch
                checked={draft.computerUseConfirmSensitive ?? true}
                onChange={(v) => onCommit({ computerUseConfirmSensitive: v })}
              />
            </div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>自动接管</div>
                <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
                  移动鼠标或双击 Esc 时立即暂停并保留现场
                </div>
              </div>
              <Switch
                checked={draft.computerUseTakeoverOnInput ?? true}
                onChange={(v) => onCommit({ computerUseTakeoverOnInput: v })}
              />
            </div>
          </div>

          {/* 4. 视觉反馈 */}
          <div>
            <div style={sectionHeading}>视觉反馈</div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>窗口流光边框</div>
              </div>
              <Switch
                checked={draft.computerUseShowGlow ?? true}
                onChange={(v) => onCommit({ computerUseShowGlow: v })}
              />
            </div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>点击波纹与控件高亮</div>
              </div>
              <Switch
                checked={draft.computerUseShowRipple ?? true}
                onChange={(v) => onCommit({ computerUseShowRipple: v })}
              />
            </div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>顶部悬浮控制条</div>
              </div>
              <Switch
                checked={draft.computerUseShowControlBar ?? true}
                onChange={(v) => onCommit({ computerUseShowControlBar: v })}
              />
            </div>
          </div>

          {/* 5. 开发者模式：浏览器增强控制（L1 CDP -> L2 AX -> L3 视觉 自动降级） */}
          <div>
            <div style={sectionHeading}>开发者模式 · 浏览器增强控制</div>

            <div style={rowStyle}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13.5, fontWeight: 500 }}>
                  <span>启用完整 CDP 访问权限</span>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      padding: "1px 6px",
                      borderRadius: 999,
                      color: "#e67e22",
                      background: "rgba(230, 126, 34, 0.12)",
                    }}
                  >
                    风险升高
                  </span>
                </div>
                <div style={{ fontSize: 12, opacity: 0.56, marginTop: 2, lineHeight: 1.45 }}>
                  检测到调试端口时优先走 L1 CDP 直读 DOM；未开启、无端口或超时时自动无感降级到 L2 增强无障碍树 → L3 视觉与键鼠。
                </div>
              </div>
              <Switch
                checked={draft.computerUseEnableCdp ?? false}
                onChange={(v) => onCommit({ computerUseEnableCdp: v })}
              />
            </div>
          </div>
        </div>

      {/* 3. Standalone CU Model configuration */}
      <div>
        <div style={{ ...sectionHeading, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span>模型配置</span>
          <button
            type="button"
            className="nd-auto-btn"
            onClick={() => setShowAddCuModel(true)}
            style={{ fontWeight: 500 }}
          >
            + 添加模型
          </button>
        </div>

        {cuModels.models.length === 0 ? (
          <div style={{ ...rowStyle, opacity: 0.52, fontSize: 12.5 }}>
            暂无专用模型
          </div>
        ) : (
          cuModels.models.map((m) => (
            <div key={m.id} style={{ ...rowStyle, padding: "10px 0" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 500 }}>{m.name}</div>
                <div style={{ fontSize: 11.5, opacity: 0.52, marginTop: 1 }}>
                  {m.model_id} · {m.base_url || m.provider}
                </div>
              </div>
              <button
                type="button"
                className="nd-auto-btn"
                disabled={savingCuModels}
                onClick={() => void handleRemoveCuModel(m.id)}
              >
                删除
              </button>
            </div>
          ))
        )}

        <div style={rowStyle}>
          <span style={{ fontSize: 13 }}>视觉规划</span>
          <CuPicker
            disabled={savingCuModels}
            value={cuModels.planner}
            options={[
              { value: "", label: "跟随主模型" },
              ...cuModels.models.map((m) => ({ value: m.id, label: m.name })),
            ]}
            onChange={(planner) =>
              void persistCuModels({
                planner,
                decide: cuModels.decide,
                ground: cuModels.ground,
                models: cuModels.models,
              })
            }
          />
        </div>

        <div style={rowStyle}>
          <span style={{ fontSize: 13 }}>快速判断</span>
          <CuPicker
            disabled={savingCuModels}
            value={cuModels.decide}
            options={[
              { value: "", label: "自动选择" },
              ...cuModels.models.map((m) => ({ value: m.id, label: m.name })),
            ]}
            onChange={(decide) =>
              void persistCuModels({
                planner: cuModels.planner,
                decide,
                ground: cuModels.ground,
                models: cuModels.models,
              })
            }
          />
        </div>

        <div style={rowStyle}>
          <span style={{ fontSize: 13 }}>坐标定位</span>
          <CuPicker
            disabled={savingCuModels}
            value={cuModels.ground}
            options={[
              { value: "", label: "跟随规划模型" },
              ...cuModels.models.map((m) => ({ value: m.id, label: m.name })),
            ]}
            onChange={(ground) =>
              void persistCuModels({
                planner: cuModels.planner,
                decide: cuModels.decide,
                ground,
                models: cuModels.models,
              })
            }
          />
        </div>
      </div>

      {/* 4. macOS system permissions */}
      <DesktopPermissionsCard variant="flat" />

      {/* 4. Advanced limits (subtle collapsible hairline footer) */}
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: showAdvanced ? 10 : 0 }}>
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            style={{
              border: "none",
              background: "none",
              padding: 0,
              color: "inherit",
              fontSize: 12.5,
              fontWeight: 500,
              opacity: 0.65,
              cursor: "pointer",
            }}
          >
            {showAdvanced ? "▾ 高级上限" : "▸ 高级上限"}
          </button>
          {showAdvanced ? (
            <button type="button" className="nd-auto-btn" onClick={resetDefaults}>
              恢复默认
            </button>
          ) : null}
        </div>

        {showAdvanced ? (
          <div>
            <div style={{ ...rowStyle, padding: "10px 0" }}>
              <span style={{ fontSize: 13 }}>最长运行时间（分钟）</span>
              <input
                type="number"
                min={1}
                max={120}
                step={1}
                value={timeoutMins}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(n)) {
                    onCommit({ computerUseTimeoutSecs: Math.max(1, Math.min(120, n)) * 60 });
                  }
                }}
                style={{
                  width: 80,
                  padding: "4px 8px",
                  borderRadius: 7,
                  border: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.3)) 95%, transparent)",
                  background: "transparent",
                  color: "inherit",
                  textAlign: "right",
                }}
              />
            </div>

            <div style={{ ...rowStyle, padding: "10px 0" }}>
              <span style={{ fontSize: 13 }}>最大执行轮次</span>
              <input
                type="number"
                min={1}
                max={200}
                step={2}
                value={draft.computerUseMaxRounds ?? 24}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(n)) {
                    onCommit({ computerUseMaxRounds: Math.max(1, Math.min(200, n)) });
                  }
                }}
                style={{
                  width: 80,
                  padding: "4px 8px",
                  borderRadius: 7,
                  border: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.3)) 95%, transparent)",
                  background: "transparent",
                  color: "inherit",
                  textAlign: "right",
                }}
              />
            </div>
          </div>
        ) : null}
      </div>
      {showAddCuModel ? (
        <div
          className="nd-overlay nd-overlay-center"
          onMouseDown={savingCuModels ? undefined : () => setShowAddCuModel(false)}
        >
          <div
            className="nd-dialog"
            role="dialog"
            aria-modal="true"
            style={{ width: 420, maxWidth: "92vw" }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-add-model-head">
              <h2>添加模型</h2>
              <button
                type="button"
                className="icon-btn"
                disabled={savingCuModels}
                aria-label="取消"
                onClick={() => setShowAddCuModel(false)}
              >
                <Icon name="x" size={14} />
              </button>
            </header>
            <div className="nd-add-model-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                <span>名称</span>
                <input
                  className="nd-input"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Qwen2.5-VL-3B 本地"
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                <span>协议</span>
                <CuPicker
                  fullWidth
                  value={newProvider}
                  options={PROVIDER_OPTIONS}
                  onChange={(next) => {
                    setNewProvider(next);
                    if (next === "qwen_realtime" && newBaseUrl === "http://127.0.0.1:8000/v1") {
                      setNewBaseUrl("wss://dashscope.aliyuncs.com/api-ws/v1/realtime");
                    } else if (next === "openrouter_realtime") {
                      setNewBaseUrl("wss://openrouter.ai/api/alpha/realtime");
                    } else if (next !== "qwen_realtime" && (newBaseUrl === "wss://dashscope.aliyuncs.com/api-ws/v1/realtime" || newBaseUrl === "wss://openrouter.ai/api/alpha/realtime")) {
                      setNewBaseUrl("http://127.0.0.1:8000/v1");
                    }
                  }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                <span>Base URL</span>
                <input
                  className="nd-input"
                  value={newBaseUrl}
                  onChange={(e) => setNewBaseUrl(e.target.value)}
                  placeholder={
                    newProvider === "qwen_realtime"
                      ? "wss://ws-xxxx.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime"
                      : newProvider === "openrouter_realtime"
                        ? "wss://openrouter.ai/api/alpha/realtime"
                        : "http://127.0.0.1:8000/v1"
                  }
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                <span>Model ID</span>
                <input
                  className="nd-input"
                  value={newModelId}
                  onChange={(e) => setNewModelId(e.target.value)}
                  placeholder={
                    newProvider === "qwen_realtime"
                      ? "qwen3.8-omni-flash-realtime"
                      : newProvider === "openrouter_realtime"
                        ? "google/gemini-4-live"
                        : "Qwen2.5-VL-3B-Instruct-4bit"
                  }
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                <span>API Key</span>
                <input
                  className="nd-input"
                  type="password"
                  value={newApiKey}
                  onChange={(e) => setNewApiKey(e.target.value)}
                  placeholder="可选"
                />
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
                <button type="button" className="nd-auto-btn" onClick={() => setShowAddCuModel(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="nd-auto-btn"
                  disabled={savingCuModels}
                  onClick={() => void handleAddCuModel()}
                  style={{ fontWeight: 600 }}
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
