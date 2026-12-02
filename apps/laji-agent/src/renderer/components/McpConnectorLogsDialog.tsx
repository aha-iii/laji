// MCP connector logs — view + copy in modal (Cursor-style header, no footer).

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { McpServerStatusProto } from "@laji/client-core/shared/protocol";

import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { buildMcpConnectorLogText } from "../mcp-connector-logs";

type StatusKind = "online" | "failed" | "disabled" | "pending" | "needs_auth";

interface Props {
  name: string;
  endpoint: string;
  statusKind: StatusKind;
  statusLabelKey: MessageKey;
  runtime: McpServerStatusProto | null;
  avatarHue: number;
  onClose(): void;
}

export function McpConnectorLogsDialog({
  name,
  endpoint,
  statusKind,
  statusLabelKey,
  runtime: initialRuntime,
  avatarHue,
  onClose,
}: Props) {
  const t = useT();
  const [loading, setLoading] = useState(true);
  const [logText, setLogText] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const list = await invoke("mcp:list", {});
        const rt = list.servers.find((s) => s.name === name) ?? initialRuntime;
        const text = buildMcpConnectorLogText(name, endpoint, rt);
        if (!cancelled) setLogText(text);
      } catch {
        const text = buildMcpConnectorLogText(name, endpoint, initialRuntime);
        if (!cancelled) setLogText(text);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [name, endpoint, initialRuntime]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onCopy = useCallback(async () => {
    if (!logText.trim()) return;
    try {
      await navigator.clipboard.writeText(logText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard denied — silent */
    }
  }, [logText]);

  const empty = !loading && logText.trim() === "";

  return createPortal(
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-mcp-logs-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-logs-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-mcp-logs-head">
          <div className="nd-mcp-logs-head-left">
            <div className="nd-mcp-avatar xs" style={{ ["--avatar-h" as string]: `${avatarHue}` }}>
              {(name[0] ?? "?").toUpperCase()}
            </div>
            <h2 className="nd-mcp-logs-title" id="mcp-logs-title" title={name}>
              {name}
            </h2>
            <span className={`nd-mcp-status-badge ${statusKind}`}>{t(statusLabelKey)}</span>
          </div>
          <div className="nd-mcp-logs-head-right">
            <button
              type="button"
              className={`nd-mcp-logs-copy${copied ? " copied" : ""}`}
              disabled={loading || empty}
              onClick={() => void onCopy()}
            >
              {copied ? t("connectors.copiedShort") : t("connectors.logs.copy")}
            </button>
            <button type="button" className="icon-btn nd-mcp-logs-close" aria-label={t("connectors.form.cancel")} onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </div>
        </header>

        <div className="nd-mcp-logs-body">
          {loading ? (
            <div className="nd-mcp-logs-state">
              <span className="spinner" aria-hidden />
              <p className="nd-mcp-logs-state-title">{t("connectors.logs.loading")}</p>
            </div>
          ) : empty ? (
            <div className="nd-mcp-logs-state">
              <span className="nd-mcp-logs-state-icon" aria-hidden>
                —
              </span>
              <p className="nd-mcp-logs-state-title">{t("connectors.logs.empty")}</p>
            </div>
          ) : (
            <pre className="nd-mcp-logs-scroll">{logText}</pre>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
