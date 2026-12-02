// MCP connectors: custom registry with live runtime status on one list.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { McpServerStatusProto, ToolInfoProto } from "@laji/client-core/shared/protocol";

import type { McpCustomCard, McpCustomListView, McpCustomSaveResult, McpListView } from "../../shared/desktop-messages";
import { formatSingleServerJson } from "../../shared/mcp-cursor-json";
import { mcpToolsForServer } from "../../shared/mcp-tools";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import type { McpJsonDialogMode } from "./McpJsonDialog";
import { McpJsonDialog } from "./McpJsonDialog";
import { McpToolChipBar } from "./McpToolChipBar";
import { CapabilityHubTabs } from "./CapabilityHubTabs";

interface Props {
  onNotify(level: "info" | "error", message: string): void;
  onNavigate?(route: "workshop" | "skills" | "connectors"): void;
  onComingSoon?(feature: string): void;
}

type Filter = "all" | "online" | "failed" | "disabled";
type StatusKind = "online" | "failed" | "disabled" | "pending";

interface DialogState {
  mode: McpJsonDialogMode;
  name?: string;
  entry?: McpCustomCard["entry"];
}

interface RowStatus {
  kind: StatusKind;
  label: MessageKey;
  detail?: string;
}

interface ConnectorRowModel {
  key: string;
  name: string;
  endpoint: string;
  status: RowStatus;
  disabled: boolean;
  toolCount?: number;
  custom?: McpCustomCard;
  readonly?: boolean;
}

function rowStatus(
  name: string,
  disabled: boolean,
  runtimeByName: Map<string, McpServerStatusProto>,
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
): RowStatus {
  if (disabled) return { kind: "disabled", label: "connectors.status.disabled" };
  const rt = runtimeByName.get(name);
  if (!rt) return { kind: "pending", label: "connectors.status.pending" };
  if (rt.error) return { kind: "failed", label: "connectors.status.failed", detail: rt.error };
  return {
    kind: "online",
    label: "connectors.status.online",
    detail: t("settings.mcp.tools", { count: rt.tool_count }),
  };
}

function runtimeOnlyStatus(s: McpServerStatusProto, t: (k: MessageKey, p?: Record<string, string | number>) => string): RowStatus {
  if (s.error) return { kind: "failed", label: "connectors.status.failed", detail: s.error };
  return {
    kind: "online",
    label: "connectors.status.online",
    detail: s.remote_name !== "" ? `${s.remote_name} ${s.remote_version}`.trim() : t("settings.mcp.tools", { count: s.tool_count }),
  };
}

function matchesFilter(row: ConnectorRowModel, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "disabled") return row.disabled;
  if (filter === "online") return !row.disabled && row.status.kind === "online";
  if (filter === "failed") return !row.disabled && row.status.kind === "failed";
  return true;
}

function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

export function ConnectorsView({ onNotify, onNavigate, onComingSoon }: Props) {
  const t = useT();
  const [custom, setCustom] = useState<McpCustomListView | null>(null);
  const [runtime, setRuntime] = useState<McpListView | null>(null);
  const [allTools, setAllTools] = useState<ToolInfoProto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionName, setActionName] = useState<string | null>(null);
  const [togglingName, setTogglingName] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setError(null);
    Promise.all([invoke("mcp:customList", {}), invoke("mcp:list", {}), invoke("daemon:tools", {})]).then(
      ([c, r, toolsView]) => {
        setCustom(c);
        setRuntime(r);
        setAllTools(toolsView.tools ?? []);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const runtimeByName = useMemo(() => {
    const map = new Map<string, McpServerStatusProto>();
    for (const s of runtime?.servers ?? []) map.set(s.name, s);
    return map;
  }, [runtime]);

  const allRows = useMemo((): ConnectorRowModel[] => {
    const customServers = custom?.servers ?? [];
    const customNames = new Set(customServers.map((c) => c.name));
    const out: ConnectorRowModel[] = [];

    for (const c of customServers) {
      const status = rowStatus(c.name, c.disabled, runtimeByName, t);
      const rt = runtimeByName.get(c.name);
      out.push({
        key: c.name,
        name: c.name,
        endpoint: c.summary,
        status,
        disabled: c.disabled,
        toolCount: rt?.tool_count,
        custom: c,
      });
    }

    for (const s of runtime?.servers ?? []) {
      if (customNames.has(s.name)) continue;
      const status = runtimeOnlyStatus(s, t);
      const subtitle = s.url !== "" ? s.url : t("settings.mcp.online");
      out.push({
        key: `rt:${s.name}`,
        name: s.name,
        endpoint: subtitle,
        status,
        disabled: false,
        toolCount: s.tool_count,
        readonly: true,
      });
    }

    return out;
  }, [custom, runtime, runtimeByName, t]);

  const stats = useMemo(() => {
    let online = 0;
    let failed = 0;
    let disabled = 0;
    for (const row of allRows) {
      if (row.disabled) disabled += 1;
      else if (row.status.kind === "online") online += 1;
      else if (row.status.kind === "failed") failed += 1;
    }
    return { total: allRows.length, online, failed, disabled };
  }, [allRows]);

  const rows = useMemo((): ConnectorRowModel[] => {
    const q = query.trim().toLowerCase();
    return allRows.filter((row) => {
      if (!matchesFilter(row, filter)) return false;
      if (q === "") return true;
      return row.name.toLowerCase().includes(q) || row.endpoint.toLowerCase().includes(q);
    });
  }, [allRows, query, filter]);

  const applyMcpResult = async (res: McpCustomSaveResult) => {
    if (res.needsRestart) {
      await invoke("daemon:restart", {});
      onNotify("info", t("connectors.savedRestart"));
    } else if (!res.disabled) {
      const reload = await invoke("mcp:reload", { name: res.name });
      const err = reload.server?.error ?? "";
      if (err !== "") onNotify("error", t("connectors.reload.failed", { name: res.name, detail: err }));
      else onNotify("info", t("connectors.savedReload"));
    } else {
      onNotify("info", t("connectors.saved"));
    }
  };

  const applyChange = async (run: () => Promise<McpCustomSaveResult>) => {
    setBusy(true);
    try {
      const res = await run();
      await applyMcpResult(res);
      refresh();
      setDialog(null);
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setActionName(null);
    }
  };

  const saveJson = (text: string, previousName?: string) => {
    void applyChange(() => invoke("mcp:customSave", { text, previousName }));
  };

  const toggleEnabled = (card: McpCustomCard, enabled: boolean) => {
    const name = card.name;
    setCustom((prev) => {
      if (prev === null) return prev;
      return {
        ...prev,
        servers: prev.servers.map((s) =>
          s.name === name
            ? {
                ...s,
                disabled: !enabled,
                entry: enabled ? { ...s.entry, disabled: undefined } : { ...s.entry, disabled: true },
              }
            : s,
        ),
      };
    });
    setTogglingName(name);
    void (async () => {
      try {
        const entry = { ...card.entry };
        if (enabled) delete entry.disabled;
        else entry.disabled = true;
        const text = formatSingleServerJson(name, entry);
        const res = await invoke("mcp:customSave", { text, previousName: name });
        if (res.needsRestart) {
          void invoke("daemon:restart", {}).then(
            () => refresh(),
            (e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)),
          );
        } else if (!res.disabled) {
          const reload = await invoke("mcp:reload", { name: res.name });
          const err = reload.server?.error ?? "";
          if (err !== "") onNotify("error", t("connectors.reload.failed", { name: res.name, detail: err }));
          refresh();
        } else {
          refresh();
        }
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
        refresh();
      } finally {
        setTogglingName((cur) => (cur === name ? null : cur));
      }
    })();
  };

  const removeCustom = (name: string) => {
    if (!window.confirm(t("connectors.remove.confirm", { name }))) return;
    void applyChange(() => invoke("mcp:customDelete", { name }));
  };

  const reloadServer = async (name: string) => {
    setActionName(name);
    try {
      const res = await invoke("mcp:reload", { name });
      const err = res.server?.error ?? "";
      if (err !== "") onNotify("error", t("connectors.reload.failed", { name, detail: err }));
      else onNotify("info", t("connectors.reload.ok", { name }));
      refresh();
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setActionName(null);
    }
  };

  const copyLog = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify("info", t("connectors.copied"));
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    }
  };

  const totalCustom = custom?.servers.length ?? 0;

  const filterOptions: { key: Filter; label: MessageKey; count: number }[] = [
    { key: "all", label: "connectors.filter.all", count: stats.total },
    { key: "online", label: "connectors.stats.online", count: stats.online },
    { key: "failed", label: "connectors.stats.failed", count: stats.failed },
    { key: "disabled", label: "connectors.stats.disabled", count: stats.disabled },
  ];

  return (
    <div className="nd-page nd-connectors nd-connectors-hub">
      {onNavigate && onComingSoon ? (
        <CapabilityHubTabs
          active="connectors"
          onSelect={(tab) => {
            if (tab === "skills") onNavigate("skills");
            if (tab === "workshop") onNavigate("workshop");
          }}
        />
      ) : (
        <header className="nd-page-header">
          <div>
            <h1>{t("connectors.title")}</h1>
            <p className="nd-page-sub">{t("hub.subtitle.connectors")}</p>
          </div>
        </header>
      )}

      <div className="nd-connectors-top">
        <div className="nd-cap-hub-search nd-connectors-search-wrap">
          <Icon name="search" size={16} />
          <input
            className="nd-connectors-search"
            type="search"
            placeholder={t("connectors.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {custom !== null && runtime !== null ? (
          <div className="nd-segmented nd-connectors-filter" role="tablist" aria-label={t("connectors.title")}>
            {filterOptions.map((opt) => (
              <button
                key={opt.key}
                type="button"
                role="tab"
                aria-selected={filter === opt.key}
                className={filter === opt.key ? "active" : ""}
                onClick={() => setFilter(opt.key)}
              >
                {t(opt.label)}
                <span className="nd-cap-hub-badge">{opt.count}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="nd-connectors-top-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setDialog({ mode: "add" })}>
            <Icon name="plus" size={12} /> {t("connectors.add")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={refresh} title={t("settings.mcp.refresh")}>
            <Icon name="refresh" size={12} />
          </button>
        </div>
      </div>

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : custom === null || runtime === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : rows.length === 0 ? (
        <div className="nd-page-empty nd-connectors-empty">
          {totalCustom === 0 && filter === "all" && query === "" ? (
            <>
              <div className="nd-connectors-empty-icon">
                <Icon name="plug" size={28} />
              </div>
              <h2>{t("connectors.custom.emptyTitle")}</h2>
              <p>{t("connectors.custom.empty")}</p>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setDialog({ mode: "add" })}>
                {t("connectors.addFirst")}
              </button>
            </>
          ) : (
            <p>{t("connectors.noMatch")}</p>
          )}
        </div>
      ) : (
        <div className="nd-connector-cards">
          {rows.map((row) => {
            const acting = actionName === row.name;
            const c = row.custom;
            return (
              <ConnectorCard
                key={row.key}
                name={row.name}
                endpoint={row.endpoint}
                status={row.status}
                disabled={row.disabled}
                toolCount={row.toolCount}
                tools={mcpToolsForServer(allTools, row.name)}
                readonly={row.readonly}
                acting={acting}
                busy={busy}
                toggling={togglingName === row.name}
                onToggle={c ? (enabled) => toggleEnabled(c, enabled) : undefined}
                onEdit={c ? () => setDialog({ mode: "edit", name: c.name, entry: c.entry }) : undefined}
                onReload={row.disabled ? undefined : () => void reloadServer(row.name)}
                onRemove={c ? () => removeCustom(c.name) : undefined}
                onCopyLog={(text) => void copyLog(text)}
                t={t}
              />
            );
          })}
        </div>
      )}

      {dialog !== null ? (
        <McpJsonDialog
          mode={dialog.mode}
          name={dialog.name}
          entry={dialog.entry}
          busy={busy}
          onClose={() => {
            if (!busy) setDialog(null);
          }}
          onSave={saveJson}
        />
      ) : null}
    </div>
  );
}

function ConnectorCard({
  name,
  endpoint,
  status,
  disabled,
  toolCount,
  tools,
  readonly,
  acting,
  busy,
  toggling,
  onToggle,
  onEdit,
  onReload,
  onRemove,
  onCopyLog,
  t,
}: {
  name: string;
  endpoint: string;
  status: RowStatus;
  disabled: boolean;
  toolCount?: number;
  tools: ToolInfoProto[];
  readonly?: boolean;
  acting: boolean;
  busy: boolean;
  toggling: boolean;
  onToggle?(enabled: boolean): void;
  onEdit?(): void;
  onReload?(): void;
  onRemove?(): void;
  onCopyLog(text: string): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const statusKind = disabled ? "disabled" : status.kind;
  const showTools = !disabled && status.kind === "online" && tools.length > 0;
  const toolLabel =
    toolCount !== undefined && toolCount > 0 ? t("connectors.tools", { count: toolCount }) : t("connectors.kind.tools");

  let descText = endpoint;
  if (!disabled) {
    if (status.kind === "failed" && status.detail) descText = status.detail;
    else if (status.kind === "pending") descText = t("connectors.panel.pending");
    else if (status.kind === "online" && tools.length === 0 && endpoint === "") descText = t("connectors.tools.empty");
    else if (status.kind === "online" && endpoint === "") descText = toolLabel;
  }

  const logText = status.detail ?? endpoint;
  const cardBusy = busy || toggling;
  const showFoot = (onReload && !disabled) || logText !== "";
  const showDesc = descText.trim() !== "";

  return (
    <article className={`nd-mcp-tile ${statusKind}${showTools ? " has-tools" : ""}`}>
      <div className="nd-mcp-tile-head">
        <div className="nd-mcp-tile-brand">
          <div className="nd-mcp-avatar sm" style={{ ["--avatar-h" as string]: `${avatarHue(name)}` }}>
            {(name[0] ?? "?").toUpperCase()}
          </div>
          <div className="nd-mcp-tile-title">
            <h3 title={name}>{name}</h3>
            <span className={`nd-mcp-status-badge ${statusKind}`}>{t(status.label)}</span>
            {readonly ? <span className="nd-mcp-tag">{t("connectors.badge.config")}</span> : null}
          </div>
        </div>
        <div className="nd-mcp-tile-ops">
          <div className="nd-mcp-tile-menu">
            {onEdit ? (
              <button type="button" className="nd-mcp-icon-btn" disabled={cardBusy} title={t("connectors.action.edit")} onClick={onEdit}>
                <Icon name="pencil" size={13} />
              </button>
            ) : null}
            {onRemove ? (
              <button type="button" className="nd-mcp-icon-btn danger" disabled={cardBusy} title={t("connectors.action.remove")} onClick={onRemove}>
                <Icon name="x" size={13} />
              </button>
            ) : null}
          </div>
          {onToggle ? (
            <label className={`nd-switch sm ${toggling ? "pending" : ""}`} title={t("connectors.toggle")}>
              <input
                type="checkbox"
                checked={!disabled}
                disabled={toggling}
                aria-label={t("connectors.toggle")}
                onChange={(e) => onToggle(e.target.checked)}
              />
              <span className="nd-switch-track" />
            </label>
          ) : null}
        </div>
      </div>

      {showDesc ? (
        <p className="nd-mcp-tile-desc" title={descText}>
          {descText}
        </p>
      ) : null}

      {showTools ? (
        <div className="nd-mcp-tile-tools">
          <McpToolChipBar serverName={name} tools={tools} compact />
        </div>
      ) : null}

      {showFoot ? (
        <div className="nd-mcp-tile-foot">
          {onReload && !disabled ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy || acting} onClick={onReload}>
              {acting ? t("connectors.action.working") : t("connectors.action.reload")}
            </button>
          ) : null}
          <button type="button" className="nd-mcp-tile-link" disabled={cardBusy} onClick={() => onCopyLog(logText)}>
            {t("connectors.action.copyLog")}
          </button>
        </div>
      ) : null}
    </article>
  );
}
