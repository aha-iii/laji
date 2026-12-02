// Helpers for MCP tool names from `ListTools` (`mcp:<server>:<tool>`).

import type { ToolInfoProto, ToolKindProto } from "@laji/client-core/shared/protocol";

export function mcpToolsForServer(tools: readonly ToolInfoProto[], serverName: string): ToolInfoProto[] {
  const prefix = `mcp:${serverName}:`;
  return tools.filter((t) => t.name.startsWith(prefix)).sort((a, b) => a.name.localeCompare(b.name));
}

export function mcpToolLocalName(fullName: string, serverName: string): string {
  const prefix = `mcp:${serverName}:`;
  return fullName.startsWith(prefix) ? fullName.slice(prefix.length) : fullName;
}

export function toolKindKey(kind: ToolKindProto | number | undefined): "read_only" | "write" | "execute" | "unknown" {
  if (kind === "TOOL_KIND_READ_ONLY" || kind === 1) return "read_only";
  if (kind === "TOOL_KIND_WRITE" || kind === 2) return "write";
  if (kind === "TOOL_KIND_EXECUTE" || kind === 3) return "execute";
  return "unknown";
}

export interface SchemaProperty {
  name: string;
  type: string;
  description?: string;
  required: boolean;
}

function schemaTypeLabel(meta: Record<string, unknown>): string {
  const t = meta.type;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === "string").join(" | ") || "any";
  if (meta.enum !== undefined) return "enum";
  if (meta.items !== undefined) return "array";
  return "any";
}

/** Resolve MCP / JSON Schema object that may nest `inputSchema` or `allOf`. */
function resolveSchemaRoot(raw: Record<string, unknown>): Record<string, unknown> | null {
  const nested = raw.inputSchema;
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  if (raw.properties !== null && typeof raw.properties === "object" && !Array.isArray(raw.properties)) {
    return raw;
  }
  const allOf = raw.allOf;
  if (!Array.isArray(allOf)) return null;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const part of allOf) {
    if (part === null || typeof part !== "object" || Array.isArray(part)) continue;
    const obj = part as Record<string, unknown>;
    const props = obj.properties;
    if (props !== null && typeof props === "object" && !Array.isArray(props)) {
      Object.assign(properties, props as Record<string, unknown>);
    }
    if (Array.isArray(obj.required)) {
      for (const name of obj.required) {
        if (typeof name === "string" && !required.includes(name)) required.push(name);
      }
    }
  }
  if (Object.keys(properties).length === 0) return null;
  return { type: "object", properties, required };
}

/** Best-effort parse of JSON Schema for UI listing. */
export function schemaProperties(schemaJson: string | undefined): SchemaProperty[] {
  if (schemaJson === undefined || schemaJson.trim() === "" || schemaJson.trim() === "{}") return [];
  try {
    const parsed = JSON.parse(schemaJson) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const root = resolveSchemaRoot(parsed as Record<string, unknown>);
    if (root === null) return [];
    const props = root.properties;
    if (props === null || typeof props !== "object" || Array.isArray(props)) return [];
    const required = Array.isArray(root.required) ? root.required.filter((x): x is string => typeof x === "string") : [];
    const requiredSet = new Set(required);
    return Object.entries(props as Record<string, unknown>)
      .map(([name, value]) => {
        const meta = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
        const type = schemaTypeLabel(meta);
        const description = typeof meta.description === "string" ? meta.description : undefined;
        return { name, type, description, required: requiredSet.has(name) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function schemaParamPreview(schemaJson: string | undefined, max = 4): string {
  const names = schemaProperties(schemaJson).map((p) => p.name);
  if (names.length === 0) return "";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}
