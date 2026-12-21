import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { DEFAULT_SETTINGS, type DesktopSettings } from "../../shared/settings";
import { invoke } from "../bridge";
import { DesktopPermissionsCard } from "./DesktopPermissionsCard";

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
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

export function ComputerUseSettings({ draft, onCommit }: Props) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [approvalsLoaded, setApprovalsLoaded] = useState(false);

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

      {/* 3. macOS system permissions */}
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
    </div>
  );
}
