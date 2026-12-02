import type { ComposerConnectorOption, ComposerConnectorScope, ComposerConnectorStatus } from "./model";
import type { McpServerStatusProto } from "./protocol";

export function mcpStateLabel(s: McpServerStatusProto): string {
  const st = s.state;
  if (typeof st === "string") return st;
  if (typeof st === "number") {
    switch (st) {
      case 1:
        return "MCP_SERVER_STATE_ONLINE";
      case 2:
        return "MCP_SERVER_STATE_FAILED";
      case 3:
        return "MCP_SERVER_STATE_DISCONNECTED";
      case 4:
        return "MCP_SERVER_STATE_RECONNECTING";
      case 5:
        return "MCP_SERVER_STATE_NEEDS_AUTH";
      default:
        return "MCP_SERVER_STATE_UNSPECIFIED";
    }
  }
  return "MCP_SERVER_STATE_UNSPECIFIED";
}

function connectorStatus(s: McpServerStatusProto): ComposerConnectorStatus {
  const err = (s.error ?? "").trim();
  if (err !== "") return "error";
  const state = mcpStateLabel(s);
  if (state.includes("FAILED")) return "error";
  if (state.includes("NEEDS_AUTH")) return "pending";
  if (state.includes("DISCONNECTED") || state.includes("UNSPECIFIED")) return "pending";
  if ((s.tool_count ?? 0) > 0 || state.includes("ONLINE")) return "online";
  const lastErr = (s.last_error ?? "").trim();
  if (lastErr !== "") return "error";
  return "pending";
}

function connectorDescription(s: McpServerStatusProto, status: ComposerConnectorStatus): string {
  if (status === "error") {
    const err = (s.error ?? s.last_error ?? "").trim();
    return err.length > 120 ? `${err.slice(0, 117)}…` : err;
  }
  const transport = s.transport?.trim() || "stdio";
  const tools = s.tool_count ?? 0;
  return `${transport} · ${tools} tools`;
}

/** Map daemon MCP status rows to composer toggle entries (includes errored servers). */
export function mcpServersToComposerConnectors(
  servers: readonly McpServerStatusProto[],
  scope: ComposerConnectorScope = "user",
): ComposerConnectorOption[] {
  return servers
    .filter((s) => s.name.trim() !== "")
    .map((s) => {
      const status = connectorStatus(s);
      return {
        name: s.name,
        description: connectorDescription(s, status),
        status,
        statusDetail: status === "error" ? (s.error ?? s.last_error ?? "").trim() || undefined : undefined,
        scope,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
