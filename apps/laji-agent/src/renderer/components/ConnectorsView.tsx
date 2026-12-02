// MCP connectors: custom registry with live runtime status on one list.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { mcpTrustRule } from "@laji/client-core/shared/args";
import { mcpStateLabel } from "@laji/client-core/shared/connectors";
import type { McpServerStatusProto, ToolInfoProto } from "@laji/client-core/shared/protocol";

import type { McpCustomCard, McpCustomListView, McpCustomSaveResult, McpListView } from "../../shared/desktop-messages";
import { emptyCursorDocument, formatSingleServerJson } from "../../shared/mcp-cursor-json";
import type { CursorMcpDocument } from "../../shared/mcp-cursor-json";
import { mcpToolsForServer } from "../../shared/mcp-tools";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import type { McpJsonDialogMode } from "./McpJsonDialog";
import { McpConnectorLogsDialog } from "./McpConnectorLogsDialog";
import { McpJsonDialog } from "./McpJsonDialog";
import { McpToolChipBar } from "./McpToolChipBar";
import { CapabilityHubTabs } from "./CapabilityHubTabs";
import { confirmDialog } from "./confirmBus";

interface Props {
  focusName?: string | null;
  onFocusHandled?(): void;
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
  onNavigate?(route: "workshop" | "skills" | "connectors" | "experts"): void;
  onComingSoon?(feature: string): void;
  /** `[permissions].allow` 现有规则；用来判断某台 MCP 是否已信任。 */
  allowRules?: readonly string[];
  /** 写/撤信任规则；不传则卡片上不出信任按钮。 */
  onSetTrust?(rule: string, trusted: boolean): void;
}

type Filter = "all" | "online" | "failed" | "disabled";
type StatusKind = "online" | "failed" | "disabled" | "pending" | "needs_auth";

interface DialogState {
  mode: McpJsonDialogMode;
  document?: CursorMcpDocument;
  name?: string;
  entry?: McpCustomCard["entry"];
}

interface LogsDialogState {
  name: string;
  endpoint: string;
  status: RowStatus;
  runtime: McpServerStatusProto | null;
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
  /** HTTP transport — may offer OAuth logout when online. */
  httpTransport?: boolean;
}

function runtimeRowStatus(rt: McpServerStatusProto, t: (k: MessageKey, p?: Record<string, string | number>) => string): RowStatus {
  const state = mcpStateLabel(rt);
  if (state.includes("NEEDS_AUTH")) {
    return { kind: "needs_auth", label: "connectors.status.needsAuth" };
  }
  if (rt.error) return { kind: "failed", label: "connectors.status.failed", detail: rt.error };
  if (state.includes("DISCONNECTED") || state.includes("UNSPECIFIED")) {
    return { kind: "pending", label: "connectors.status.pending" };
  }
  if (state.includes("FAILED")) {
    const detail = rt.last_error?.trim() || rt.error || undefined;
    return { kind: "failed", label: "connectors.status.failed", detail };
  }
  if (state.includes("RECONNECTING")) {
    return { kind: "pending", label: "connectors.status.pending" };
  }
  if ((rt.tool_count ?? 0) > 0 || state.includes("ONLINE")) {
    return {
      kind: "online",
      label: "connectors.status.online",
      detail: rt.remote_name !== ""
        ? `${rt.remote_name} ${rt.remote_version}`.trim()
        : t("settings.mcp.tools", { count: rt.tool_count }),
    };
  }
  return { kind: "pending", label: "connectors.status.pending" };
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
  return runtimeRowStatus(rt, t);
}

function runtimeOnlyStatus(s: McpServerStatusProto, t: (k: MessageKey, p?: Record<string, string | number>) => string): RowStatus {
  return runtimeRowStatus(s, t);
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

export function ConnectorsView({
  focusName,
  onFocusHandled,
  onNotify,
  onNavigate,
  onComingSoon,
  allowRules,
  onSetTrust,
}: Props) {
  const t = useT();
  const [custom, setCustom] = useState<McpCustomListView | null>(null);
  const [runtime, setRuntime] = useState<McpListView | null>(null);
  const [allTools, setAllTools] = useState<ToolInfoProto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [logsDialog, setLogsDialog] = useState<LogsDialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<{ name: string; authorize: boolean } | null>(null);
  /** 在途动作被取代（取消 / 开关）时自增，用来忽略迟到回来的结果。 */
  const actionGen = useRef(0);
  const actionName = action?.name ?? null;
  const [togglingName, setTogglingName] = useState<string | null>(null);
  const [togglingToolServer, setTogglingToolServer] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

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

  const clearAction = () => {
    actionGen.current += 1;
    setAction(null);
  };

  /** 「信任」= 一条 `tool:mcp:<server>:*` 放行规则，与设置页的规则列表是同一份数据。 */
  const isTrusted = (name: string): boolean => (allowRules ?? []).includes(mcpTrustRule(name));

  const askTrust = async (name: string, trusted: boolean): Promise<void> => {
    if (!onSetTrust) return;
    const ok = await confirmDialog(
      trusted
        ? {
            title: t("connectors.trust.confirm.title", { name }),
            message: t("connectors.trust.confirm.body", { name }),
            confirmLabel: t("connectors.trust.action"),
          }
        : {
            title: t("connectors.trust.revoke.title", { name }),
            message: t("connectors.trust.revoke.body", { name }),
            confirmLabel: t("connectors.trust.revoke.action"),
            danger: true,
          },
    );
    if (!ok) return;
    onSetTrust(mcpTrustRule(name), trusted);
    onNotify("info", t(trusted ? "connectors.trust.done" : "connectors.trust.revoke.done", { name }));
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!focusName || custom === null) return;
    const card = custom.servers.find((s) => s.name === focusName);
    if (!card) return;
    setDialog({ mode: "edit", name: card.name, entry: card.entry });
    onFocusHandled?.();
  }, [focusName, custom, onFocusHandled]);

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
        httpTransport: rt?.transport === "http" || c.entry.url !== undefined,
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
        httpTransport: s.transport === "http",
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

  /** 启用/保存后探测连接；401 置 NEEDS_AUTH，不自动打开 OAuth 浏览器。 */
  const probeMcpServer = async (name: string, opts?: { silent?: boolean }) => {
    const reload = await invoke("mcp:reload", { name, authorize: false });
    const err = reload.server?.error ?? "";
    if (err !== "") onNotify("error", t("connectors.reload.failed", { name, detail: err }));
    else if (!opts?.silent) onNotify("info", t("connectors.savedReload"), { archive: false });
  };

  const applyMcpResult = async (res: McpCustomSaveResult) => {
    if (res.changedNames !== undefined) {
      for (const n of res.changedNames) await probeMcpServer(n, { silent: true });
      if (res.changedNames.length > 0) onNotify("info", t("connectors.savedReload"), { archive: false });
      else onNotify("info", t("connectors.saved"), { archive: false });
      return;
    }
    if (res.needsRestart) onNotify("info", t("connectors.savedHotReload"), { archive: false });
    if (!res.disabled) await probeMcpServer(res.name);
    else if (!res.needsRestart) onNotify("info", t("connectors.saved"), { archive: false });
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
      clearAction();
    }
  };

  const saveJson = (text: string, previousName?: string) => {
    void applyChange(() => invoke("mcp:customSave", { text, previousName }));
  };

  const saveDocumentJson = (text: string) => {
    void applyChange(() => invoke("mcp:customSaveDocument", { text }));
  };

  const currentDocument = (): CursorMcpDocument => {
    const doc = emptyCursorDocument();
    if (custom !== null) {
      for (const s of custom.servers) doc.mcpServers[s.name] = s.entry;
    }
    return doc;
  };

  const toggleTool = (card: McpCustomCard, localName: string, enabled: boolean) => {
    const name = card.name;
    const current = new Set(card.entry.disabled_tools ?? []);
    if (enabled) current.delete(localName);
    else current.add(localName);
    const disabledTools = [...current].sort();
    setTogglingToolServer(name);
    void (async () => {
      try {
        await invoke("mcp:setDisabledTools", { name, disabledTools });
      } finally {
        refresh();
        setTogglingToolServer(null);
      }
    })();
  };

  const toggleEnabled = (card: McpCustomCard, enabled: boolean) => {
    const name = card.name;
    // 开关是用户对这个连接器的最新意图：让在途的授权/重连不再占着卡片。
    if (action?.name === name) clearAction();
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
        if (!res.disabled) await probeMcpServer(res.name, { silent: true });
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        refresh();
        setTogglingName((cur) => (cur === name ? null : cur));
      }
    })();
  };

  const removeCustom = async (name: string) => {
    const ok = await confirmDialog({
      title: t("connectors.remove.title"),
      message: t("connectors.remove.confirm", { name }),
      confirmLabel: t("common.remove"),
      danger: true,
    });
    if (!ok) return;
    void applyChange(() => invoke("mcp:customDelete", { name }));
  };

  const reloadServer = async (name: string, authorize: boolean) => {
    const gen = ++actionGen.current;
    setAction({ name, authorize });
    try {
      const res = await invoke("mcp:reload", { name, authorize });
      if (gen !== actionGen.current) return;
      const server = res.server;
      if (server === null) {
        onNotify("info", t("connectors.savedReload"), { archive: false });
      } else {
        const status = runtimeRowStatus(server, t);
        const detail = status.detail?.trim() ?? "";
        if (status.kind === "failed") {
          onNotify("error", t("connectors.reload.failed", { name, detail: detail !== "" ? detail : t("connectors.status.failed") }));
        } else if (status.kind === "needs_auth") {
          onNotify("info", t("connectors.reload.needsAuth", { name }));
        } else {
          onNotify("info", t("connectors.reload.ok", { name }));
        }
      }
    } catch (e) {
      if (gen !== actionGen.current) return;
      onNotify(
        "error",
        t("connectors.reload.failed", { name, detail: e instanceof Error ? e.message : String(e) }),
      );
    } finally {
      if (gen === actionGen.current) setAction(null);
      refresh();
    }
  };

  /**
   * 放弃正在等待的浏览器授权：立刻解锁卡片，并清掉已写入的 token，使状态回到「需要认证」。
   * 守护进程侧那次 RPC 仍会等到它自己的超时，但它的结果会被 `actionGen` 丢弃。
   */
  const cancelAuth = (name: string) => {
    clearAction();
    onNotify("info", t("connectors.auth.cancelled", { name }));
    void (async () => {
      try {
        await invoke("mcp:logout", { name });
      } catch {
        /* 守护进程仍在等回调时无需本地补偿 */
      }
      refresh();
    })();
  };

  const logoutServer = async (name: string) => {
    const gen = ++actionGen.current;
    setAction({ name, authorize: false });
    try {
      await invoke("mcp:logout", { name });
      if (gen !== actionGen.current) return;
      onNotify("info", t("connectors.logout.ok", { name }));
    } catch (e) {
      if (gen !== actionGen.current) return;
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === actionGen.current) setAction(null);
      refresh();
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
            if (tab !== "connectors") onNavigate(tab);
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
          <div className="nd-topbar-more" ref={menuRef}>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${menuOpen ? " open" : ""}`}
              disabled={busy}
              title={t("connectors.menu")}
              aria-label={t("connectors.menu")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Icon name="settings" size={14} />
            </button>
            {menuOpen ? (
              <div className="nd-topbar-more-pop" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="nd-topbar-more-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setDialog({ mode: "add" });
                  }}
                >
                  <Icon name="plus" size={14} />
                  {t("connectors.menu.add")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-topbar-more-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setDialog({ mode: "bulk", document: currentDocument() });
                  }}
                >
                  <Icon name="pencil" size={14} />
                  {t("connectors.menu.editJson")}
                </button>
              </div>
            ) : null}
          </div>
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
          totalCustom === 0 && filter === "all" && query === "" ? (
            <div className="nd-page-empty nd-connectors-empty">
              <div className="nd-connectors-empty-icon">
                <Icon name="plug" size={28} />
              </div>
              <h2>{t("connectors.custom.emptyTitle")}</h2>
              <p>{t("connectors.custom.empty")}</p>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setDialog({ mode: "add" })}>
                {t("connectors.addFirst")}
              </button>
            </div>
          ) : (
            <div className="nd-page-empty nd-connectors-no-match">
              <p>{t("connectors.noMatch")}</p>
            </div>
          )
        ) : (
          <div className="nd-connector-cards">
            {rows.map((row) => {
              const acting = actionName === row.name;
              const authWaiting = acting && action?.authorize === true;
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
                  authWaiting={authWaiting}
                  onCancel={acting ? () => cancelAuth(row.name) : undefined}
                  busy={busy}
                  toggling={togglingName === row.name}
                  togglingTools={togglingToolServer === row.name}
                  onToggle={c ? (enabled) => toggleEnabled(c, enabled) : undefined}
                  onToggleTool={c ? (localName, enabled) => toggleTool(c, localName, enabled) : undefined}
                  onEdit={c ? () => setDialog({ mode: "edit", name: c.name, entry: c.entry }) : undefined}
                  onReload={
                    row.disabled
                      ? undefined
                      : () =>
                          void reloadServer(
                            row.name,
                            row.status.kind !== "online",
                          )
                  }
                  onLogout={
                    !row.disabled && row.httpTransport && row.status.kind === "online"
                      ? () => void logoutServer(row.name)
                      : undefined
                  }
  onRemove={c ? () => removeCustom(c.name) : undefined}
                  trusted={isTrusted(row.name)}
                  onTrust={
                    onSetTrust
                      ? () => void askTrust(row.name, !isTrusted(row.name))
                      : undefined
                  }
                  onShowLogs={() =>
                    setLogsDialog({
                      name: row.name,
                      endpoint: row.endpoint,
                      status: row.status,
                      runtime: runtimeByName.get(row.name) ?? null,
                    })
                  }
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
          document={dialog.document}
          busy={busy}
          onClose={() => {
            if (!busy) setDialog(null);
          }}
          onSave={dialog.mode === "bulk" ? saveDocumentJson : saveJson}
        />
      ) : null}

      {logsDialog !== null ? (
        <McpConnectorLogsDialog
          name={logsDialog.name}
          endpoint={logsDialog.endpoint}
          statusKind={logsDialog.status.kind}
          statusLabelKey={logsDialog.status.label}
          runtime={logsDialog.runtime}
          avatarHue={avatarHue(logsDialog.name)}
          onClose={() => setLogsDialog(null)}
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
  authWaiting,
  busy,
  toggling,
  togglingTools,
  onToggle,
  onToggleTool,
  onEdit,
  onReload,
  onCancel,
  onLogout,
  onRemove,
  onShowLogs,
  onTrust,
  trusted,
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
  /** `acting` 且这次动作在等浏览器授权（authorize=true）。 */
  authWaiting: boolean;
  busy: boolean;
  toggling: boolean;
  togglingTools: boolean;
  onToggle?(enabled: boolean): void;
  onToggleTool?(localName: string, enabled: boolean): void;
  onEdit?(): void;
  onReload?(): void;
  onCancel?(): void;
  onLogout?(): void;
  onRemove?(): void;
  onShowLogs(): void;
  /** 已信任：这台 MCP 的调用不再逐次审批。 */
  trusted?: boolean;
  onTrust?(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const statusKind = disabled ? "disabled" : status.kind;
  const showTools = !disabled && status.kind === "online" && tools.length > 0;
  const toolLabel =
    toolCount !== undefined && toolCount > 0 ? t("connectors.tools", { count: toolCount }) : t("connectors.kind.tools");

  let descText = endpoint;
  if (!disabled) {
    if (status.kind === "failed" && status.detail) descText = status.detail;
    else if (status.kind === "online" && tools.length === 0 && endpoint === "") descText = t("connectors.tools.empty");
    else if (status.kind === "online" && endpoint === "") descText = toolLabel;
  }

  const cardBusy = busy || toggling;
  const showConnect =
    onReload && !disabled && (status.kind === "needs_auth" || status.kind === "pending" || status.kind === "failed");
  const showReconnect = onReload && !disabled && status.kind === "online";
  const showFoot = showConnect || showReconnect || (onLogout && !disabled) || onShowLogs;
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
          {onTrust ? (
            <button
              type="button"
              className={`nd-mcp-icon-btn nd-mcp-trust${trusted ? " is-on" : ""}`}
              disabled={cardBusy}
              aria-label={t(trusted ? "connectors.trust.on.title" : "connectors.trust.off.title")}
              title={t(trusted ? "connectors.trust.on.title" : "connectors.trust.off.title")}
              onClick={onTrust}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill={trusted ? "currentColor" : "none"}
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="M8 1.8 13.2 3.6v4.2c0 3-2.2 5-5.2 6.4C5 12.8 2.8 10.8 2.8 7.8V3.6z" strokeLinejoin="round" />
              </svg>
            </button>
          ) : null}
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
          <McpToolChipBar
            serverName={name}
            tools={tools}
            compact
            toggling={togglingTools}
            onToggleTool={onToggleTool}
          />
        </div>
      ) : null}

      {showFoot ? (
        <div className="nd-mcp-tile-foot">
          {showConnect ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy || acting} onClick={onReload}>
              {acting ? t(authWaiting ? "connectors.action.waitingAuth" : "connectors.action.working") : t("connectors.action.connect")}
            </button>
          ) : null}
          {showReconnect ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy || acting} onClick={onReload}>
              {acting ? t(authWaiting ? "connectors.action.waitingAuth" : "connectors.action.working") : t("connectors.action.reload")}
            </button>
          ) : null}
          {acting && onCancel ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy} onClick={onCancel}>
              {t("connectors.action.cancelAuth")}
            </button>
          ) : null}
          {acting && !authWaiting ? (
            <span className="nd-mcp-tile-hint">{t("connectors.panel.working")}</span>
          ) : null}
          {!acting && onLogout ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy || acting} onClick={onLogout}>
              {t("connectors.action.logout")}
            </button>
          ) : null}
          {!acting ? (
            <button type="button" className="nd-mcp-tile-link" disabled={cardBusy} onClick={onShowLogs}>
              {t("connectors.action.showLog")}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
