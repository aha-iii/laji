import { mcpStateLabel } from "@laji/client-core/shared/connectors";
import type { McpServerStatusProto } from "@laji/client-core/shared/protocol";

function formatMs(ms: string | undefined): string {
  if (!ms || ms === "0") return "";
  const n = Number.parseInt(ms, 10);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n).toISOString();
  } catch {
    return ms;
  }
}

/** Plain-text diagnostic log composed from daemon runtime status (until dedicated log stream exists). */
export function buildMcpConnectorLogText(
  name: string,
  endpoint: string,
  runtime: McpServerStatusProto | null,
): string {
  const lines: string[] = [];
  lines.push(`[mcp] connector: ${name}`);

  if (runtime) {
    lines.push(`[mcp] state: ${mcpStateLabel(runtime)}`);
    if (runtime.transport?.trim()) lines.push(`[mcp] transport: ${runtime.transport.trim()}`);
    const url = runtime.url?.trim() || endpoint.trim();
    if (url) lines.push(`[mcp] url: ${url}`);
    if (runtime.remote_name?.trim()) {
      const ver = runtime.remote_version?.trim();
      lines.push(`[mcp] remote: ${runtime.remote_name.trim()}${ver ? ` ${ver}` : ""}`);
    }
    if ((runtime.tool_count ?? 0) > 0) lines.push(`[tools] registered: ${runtime.tool_count}`);
    const refreshed = formatMs(runtime.last_refresh_ms);
    if (refreshed) lines.push(`[mcp] last_refresh: ${refreshed}`);
    if (runtime.error?.trim()) lines.push(`[err] ${runtime.error.trim()}`);
    if (runtime.last_error?.trim() && runtime.last_error.trim() !== runtime.error?.trim()) {
      lines.push(`[err] last: ${runtime.last_error.trim()}`);
    }
  } else if (endpoint.trim()) {
    lines.push(`[mcp] url: ${endpoint.trim()}`);
    lines.push(`[mcp] state: pending (no runtime snapshot)`);
  }

  const body = lines.join("\n");
  if (lines.length <= 1) return "";
  return body;
}
