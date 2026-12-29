import { useEffect, useState } from "react";
import { invoke } from "../bridge";

export interface DesktopPermissionsView {
  platform: string;
  accessibility: boolean;
  screenRecording: boolean;
  needsRestart: boolean;
}

interface CardProps {
  onNotify?: (level: "info" | "error", message: string) => void;
  /** Optional initial status passed from the Just-in-Time trigger. */
  initialStatus?: DesktopPermissionsView | null;
  /** Called whenever status refreshes. */
  onStatusChange?: (status: DesktopPermissionsView) => void;
  /** Flat hairline layout for pages that don't wrap sections in boxed cards. */
  variant?: "card" | "flat";
}

/**
 * Reusable macOS Computer Use permission checklist card (Accessibility + Screen Recording).
 * Used both inline in Security Settings / Computer Use Settings and inside the Just-in-Time modal.
 */
export function DesktopPermissionsCard({
  onNotify,
  initialStatus,
  onStatusChange,
  variant = "card",
}: CardProps) {
  const [deskPerms, setDeskPerms] = useState<DesktopPermissionsView | null>(initialStatus ?? null);
  const [permBusy, setPermBusy] = useState<"accessibility" | "screen" | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const st = await invoke("desktop:permissionsStatus", {});
        if (alive) {
          setDeskPerms(st);
          onStatusChange?.(st);
        }
      } catch {
        // Older host or browser preview without Electron IPC.
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [onStatusChange]);

  const handleRequestPerm = async (kind: "accessibility" | "screen") => {
    setPermBusy(kind);
    try {
      const st = await invoke("desktop:permissionsRequest", { kind });
      setDeskPerms(st);
      onStatusChange?.(st);
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setPermBusy(null);
    }
  };

  /**
   * 把 Laji 自己递给系统设置的隐私列表：用户不用去 Finder 里翻 .app 再点「+」。
   * 必须 preventDefault，否则 Chromium 会接管这次手势，主进程的 startDrag 就没机会了。
   */
  const handleDragToSettings = (e: React.DragEvent) => {
    e.preventDefault();
    void invoke("desktop:permissionsDrag", {}).catch(() => undefined);
  };

  if (!deskPerms || deskPerms.platform !== "darwin") {
    return null;
  }

  const allReady = deskPerms.accessibility && deskPerms.screenRecording && !deskPerms.needsRestart;

  if (variant === "flat") {
    const hairline: React.CSSProperties = {
      borderBottom: "1px solid color-mix(in srgb, var(--laji-border, rgba(128,128,140,0.22)) 65%, transparent)",
    };
    const rowStyle: React.CSSProperties = {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 16,
      padding: "14px 0",
      ...hairline,
    };
    const badgeStyle = (ok: boolean): React.CSSProperties => ({
      fontSize: 12,
      fontWeight: 500,
      color: ok ? "#10b981" : "#d97706",
      flex: "none",
    });

    return (
      <div>
        <div
          style={{
            fontSize: 13.5,
            fontWeight: 600,
            paddingBottom: 10,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            ...hairline,
          }}
        >
          <span>系统权限</span>
          {!allReady ? (
            <span style={{ fontSize: 12, fontWeight: 400, opacity: 0.56 }}>
              授权后即可使用电脑操作
            </span>
          ) : null}
        </div>

        <div
          style={deskPerms.accessibility ? rowStyle : { ...rowStyle, cursor: "grab" }}
          draggable={!deskPerms.accessibility}
          onDragStart={handleDragToSettings}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 500 }}>辅助功能</div>
            <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
              {deskPerms.accessibility
                ? "读取控件与执行键鼠操作"
                : "读取控件与执行键鼠操作 · 也可把这一行直接拖进列表"}
            </div>
          </div>
          {deskPerms.accessibility ? (
            <span style={badgeStyle(true)}>已授权</span>
          ) : (
            <button
              type="button"
              onClick={() => void handleRequestPerm("accessibility")}
              disabled={permBusy === "accessibility"}
              style={{
                padding: "4px 12px",
                borderRadius: 999,
                border: "none",
                background: "var(--ui-accent, #0a84ff)",
                color: "#fff",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
                flex: "none",
              }}
            >
              {permBusy === "accessibility" ? "正在打开…" : "去授权"}
            </button>
          )}
        </div>

        <div style={rowStyle}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 500 }}>屏幕录制</div>
            <div style={{ fontSize: 12, opacity: 0.56, marginTop: 1 }}>
              实时窗口截图，首次授权后需重启 Laji
            </div>
          </div>
          {deskPerms.needsRestart ? (
            <button
              type="button"
              onClick={() => void invoke("desktop:permissionsRelaunch", {})}
              style={{
                padding: "4px 12px",
                borderRadius: 999,
                border: "1px solid rgba(245,158,11,0.45)",
                background: "rgba(245,158,11,0.12)",
                color: "#d97706",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
                flex: "none",
              }}
            >
              重启生效
            </button>
          ) : deskPerms.screenRecording ? (
            <span style={badgeStyle(true)}>已授权</span>
          ) : (
            <button
              type="button"
              onClick={() => void handleRequestPerm("screen")}
              disabled={permBusy === "screen"}
              style={{
                padding: "4px 12px",
                borderRadius: 999,
                border: "none",
                background: "var(--ui-accent, #0a84ff)",
                color: "#fff",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
                flex: "none",
              }}
            >
              {permBusy === "screen" ? "正在打开…" : "去授权"}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <section className="nd-settings-group" style={{ marginBottom: 0 }}>
      <div className="nd-settings-group-head">
        <h3>macOS 桌面操作权限（Computer Use）</h3>
        {!allReady && (
          <span className="nd-settings-hint-inline">
            点击按钮自动注册并直达系统设置
          </span>
        )}
      </div>
      <div className="nd-settings-card">
        <div
          className="nd-settings-row"
          draggable={!deskPerms.accessibility}
          onDragStart={handleDragToSettings}
          style={deskPerms.accessibility ? undefined : { cursor: "grab" }}
        >
          <div className="nd-settings-row-info">
            <div className="nd-settings-row-title">
              辅助功能（Accessibility）
              <span
                style={{
                  marginLeft: 8,
                  fontSize: 11,
                  padding: "2px 7px",
                  borderRadius: 999,
                  background: deskPerms.accessibility
                    ? "rgba(34,197,94,0.14)"
                    : "rgba(245,158,11,0.16)",
                  color: deskPerms.accessibility ? "#16a34a" : "#d97706",
                }}
              >
                {deskPerms.accessibility ? "已授权" : "未授权"}
              </span>
            </div>
            <div className="nd-settings-row-hint">
              读取控件与执行键鼠操作。
              {deskPerms.accessibility ? "" : "未授权时也可以把这一行直接拖进系统设置的列表。"}
            </div>
          </div>
          <div className="nd-settings-row-control">
            {!deskPerms.accessibility ? (
              <button
                type="button"
                className="nd-btn nd-btn-primary"
                disabled={permBusy === "accessibility"}
                onClick={() => void handleRequestPerm("accessibility")}
              >
                {permBusy === "accessibility" ? "正在打开..." : "一键前往授权"}
              </button>
            ) : (
              <span className="nd-settings-hint-inline" style={{ color: "#16a34a" }}>
                已开启
              </span>
            )}
          </div>
        </div>

        <div className="nd-settings-row">
          <div className="nd-settings-row-info">
            <div className="nd-settings-row-title">
              屏幕录制（Screen Recording）
              <span
                style={{
                  marginLeft: 8,
                  fontSize: 11,
                  padding: "2px 7px",
                  borderRadius: 999,
                  background: deskPerms.screenRecording
                    ? "rgba(34,197,94,0.14)"
                    : "rgba(245,158,11,0.16)",
                  color: deskPerms.screenRecording ? "#16a34a" : "#d97706",
                }}
              >
                {deskPerms.screenRecording ? "已授权" : "未授权"}
              </span>
            </div>
            <div className="nd-settings-row-hint">
              实时窗口截图（首次勾选后需重启 Laji）。
            </div>
          </div>
          <div className="nd-settings-row-control" style={{ display: "flex", gap: 8 }}>
            {!deskPerms.screenRecording ? (
              <button
                type="button"
                className="nd-btn nd-btn-primary"
                disabled={permBusy === "screen"}
                onClick={() => void handleRequestPerm("screen")}
              >
                {permBusy === "screen" ? "正在打开..." : "一键前往授权"}
              </button>
            ) : null}
            {deskPerms.needsRestart ? (
              <button
                type="button"
                className="nd-btn nd-btn-primary"
                onClick={() => void invoke("desktop:permissionsRelaunch", {})}
              >
                重启 Laji 生效
              </button>
            ) : deskPerms.screenRecording ? (
              <span className="nd-settings-hint-inline" style={{ color: "#16a34a" }}>
                已开启
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

interface ModalProps {
  initialStatus: DesktopPermissionsView;
  onClose: () => void;
  onNotify?: (level: "info" | "error", message: string) => void;
}

/**
 * Just-in-Time modal shown automatically when `builtin:computer_use` runs on macOS
 * while Accessibility or Screen Recording permissions are missing.
 */
export function DesktopPermissionsModal({ initialStatus, onClose, onNotify }: ModalProps) {
  const [status, setStatus] = useState<DesktopPermissionsView>(initialStatus);
  const allReady = status.accessibility && status.screenRecording && !status.needsRestart;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="需要开启桌面操作权限"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(0, 0, 0, 0.45)",
        backdropFilter: "blur(4px)",
        padding: 20,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: "min(560px, 100%)",
          background: "var(--bg-elevated, var(--surface, #fff))",
          color: "var(--fg, inherit)",
          border: "1px solid var(--border, rgba(128,128,128,0.22))",
          borderRadius: 14,
          boxShadow: "0 20px 50px rgba(0,0,0,0.28)",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>开启桌面操作权限</div>
            <div style={{ fontSize: 12, opacity: 0.72, marginTop: 2 }}>
              当前任务需要操控桌面应用，请完成以下授权（勾完开关后状态会自动变绿）：
            </div>
          </div>
          <button
            type="button"
            className="nd-btn"
            aria-label="关闭"
            onClick={onClose}
            style={{ padding: "4px 10px" }}
          >
            ✕
          </button>
        </div>

        <DesktopPermissionsCard
          initialStatus={status}
          onStatusChange={setStatus}
          onNotify={onNotify}
        />

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 2 }}>
          <button type="button" className="nd-btn" onClick={onClose}>
            {allReady ? "完成并继续" : "稍后再说"}
          </button>
        </div>
      </div>
    </div>
  );
}
