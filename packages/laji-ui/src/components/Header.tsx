import { useEffect, useRef, useState, type MouseEvent } from "react";

import type { ConnectionState, PanelConfig } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { AppLogo } from "./AppLogo";
import { Icon } from "./Icon";

interface Props {
  config: PanelConfig | null;
  connection: ConnectionState | null;
  parentRunId: string | null;
  historyOpen: boolean;
  canShare: boolean;
  onToggleHistory(): void;
  onNewSession(): void;
  /** When set, the + button opens the workspace add menu instead of starting a session immediately. */
  onAddClick?(e: MouseEvent<HTMLButtonElement>): void;
  onShare(): void;
  onShowOutput(): void;
  onReconnect(): void;
  /** When set, ⋯ menu includes floating tool rail toggle (VS Code panel). */
  floatToolRailVisible?: boolean;
  onToggleFloatToolRail?(): void;
}

export function Header({
  config,
  connection,
  parentRunId: _parentRunId,
  historyOpen,
  canShare,
  onToggleHistory,
  onNewSession,
  onAddClick,
  onShare,
  onShowOutput,
  onReconnect,
  floatToolRailVisible,
  onToggleFloatToolRail,
}: Props) {
  const t = useT();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const status = connection?.status ?? "connecting";
  const dotClass = `conn-dot conn-${status}`;
  const title =
    status === "connected"
      ? t("header.engine.title", { version: connection?.version ?? "" })
      : status === "starting" || status === "connecting"
        ? t("header.reconnecting")
        : t("header.offline.title");
  const label =
    status === "connected"
      ? t("header.online")
      : status === "disconnected"
        ? t("header.offline")
        : t("conn.reconnectingShort");

  useEffect(() => {
    if (!moreOpen) return;
    const onDoc = (e: globalThis.MouseEvent) => {
      const target = e.target as Node;
      if (moreRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [moreOpen]);

  return (
    <header className="header">
      <span className="brand">
        <AppLogo size={16} />
        <span>{t("app.name")}</span>
      </span>
      <span className="workspace" title={config?.workspaceRoot ?? ""}>
        {config?.workspaceName ?? ""}
      </span>
      {status !== "connected" ? (
        <button className={`conn ${status}`} title={title} onClick={status === "disconnected" ? onReconnect : undefined}>
          <span className={dotClass} />
          <span className="conn-label">{label}</span>
        </button>
      ) : null}
      <span className="header-toolbar">
        <button
          type="button"
          className="icon-btn"
          title={t("header.newSession")}
          onClick={onAddClick ?? onNewSession}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t("header.history")}
          aria-pressed={historyOpen}
          onClick={onToggleHistory}
        >
          <Icon name="history" />
        </button>
        <div className="header-more-wrap" ref={moreRef}>
          <button
            type="button"
            className={`icon-btn ${moreOpen ? "active" : ""}`}
            title={t("header.more")}
            aria-expanded={moreOpen}
            aria-haspopup="menu"
            onClick={() => setMoreOpen((open) => !open)}
          >
            <Icon name="more" />
          </button>
          {moreOpen ? (
            <div className="header-more-menu" role="menu">
              <button
                type="button"
                className="header-more-item"
                role="menuitem"
                disabled={!canShare}
                onClick={() => {
                  setMoreOpen(false);
                  onShare();
                }}
              >
                {t("header.share")}
              </button>
              <button
                type="button"
                className="header-more-item"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  onShowOutput();
                }}
              >
                {t("header.showOutput")}
              </button>
              {onToggleFloatToolRail ? (
                <button
                  type="button"
                  className="header-more-item"
                  role="menuitemcheckbox"
                  aria-checked={floatToolRailVisible ?? false}
                  onClick={() => {
                    setMoreOpen(false);
                    onToggleFloatToolRail();
                  }}
                >
                  {floatToolRailVisible ? "✓ " : ""}
                  {t("header.floatTools")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </span>
    </header>
  );
}
