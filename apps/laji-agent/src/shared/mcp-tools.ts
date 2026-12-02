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

export function mcpToolIsEnabled(tool: ToolInfoProto): boolean {
  return tool.disabled !== true;
}

/** Strip legacy `[MCP server]` prefix; omit placeholder text equal to tool name. */
export function mcpToolDisplayDescription(description: string, localName?: string): string {
  const text = description.trim().replace(/^\[MCP [^\]]+\]\s*/, "");
  const name = localName?.trim();
  if (name && text === name) return "";
  return text;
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
  /** `enum` / `const` 的码值，已转成展示文本。 */
  enumValues?: string[];
  /** `default` 的展示文本。 */
  defaultValue?: string;
  /** `format` / `pattern` / `minimum` … 等约束，形如 `format: date`。 */
  constraints?: string[];
  /** 数组元素类型标签（`array<string>`）。 */
  itemType?: string;
  /** 嵌套 object 的子字段。 */
  children?: SchemaProperty[];
}

const CONSTRAINT_KEYS = [
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
] as const;

/** 嵌套展开深度上限：防止 `$ref` 展开后的巨型 schema 撑爆弹层。 */
const MAX_NEST_DEPTH = 3;

type Meta = Record<string, unknown>;

function isMeta(value: unknown): value is Meta {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatScalar(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** `anyOf` / `oneOf` / `allOf` 的分支列表；没有组合关键字时为 null。 */
function unionBranches(meta: Meta): Meta[] | null {
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = meta[key];
    if (!Array.isArray(list)) continue;
    const branches = list.filter(isMeta);
    if (branches.length > 0) return branches;
  }
  return null;
}

/**
 * Merge `anyOf` / `oneOf` / `allOf` branches into one object schema.
 * `type: ["string","null"]` 形态的 union 收敛成非 null 的那个类型。
 * MCP server（尤其 .NET / OpenAPI 生成器）几乎都会产出这类结构，
 * 不展开的话参数表会整体降级成一段原始 JSON。
 */
function normalizeMeta(meta: Meta): Meta {
  const branches = unionBranches(meta);
  if (branches === null) return meta;
  const merged: Meta = {};
  const properties: Meta = {};
  const required: string[] = [];
  const types: string[] = [];
  const merge = (node: Meta): void => {
    for (const [key, value] of Object.entries(node)) {
      if (key === "anyOf" || key === "oneOf" || key === "allOf") continue;
      if (key === "properties" && isMeta(value)) {
        Object.assign(properties, value);
        continue;
      }
      if (key === "required" && Array.isArray(value)) {
        for (const name of value) {
          if (typeof name === "string" && !required.includes(name)) required.push(name);
        }
        continue;
      }
      if (key === "type") {
        for (const name of Array.isArray(value) ? value : [value]) {
          if (typeof name === "string" && !types.includes(name)) types.push(name);
        }
        continue;
      }
      if (merged[key] === undefined) merged[key] = value;
    }
  };
  merge(meta);
  for (const branch of branches) merge(normalizeMeta(branch));
  const concrete = types.filter((t) => t !== "null");
  if (concrete.length > 0) merged.type = concrete.length === 1 ? concrete[0] : concrete;
  else if (types.length > 0) merged.type = types;
  if (Object.keys(properties).length > 0) merged.properties = properties;
  if (required.length > 0) merged.required = required;
  return merged;
}

function schemaTypeLabel(meta: Meta): string {
  const t = meta.type;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) {
    const names = t.filter((x): x is string => typeof x === "string");
    if (names.length > 0) return names.join(" | ");
  }
  const branches = unionBranches(meta);
  if (branches !== null) {
    const labels: string[] = [];
    for (const branch of branches) {
      const label = schemaTypeLabel(normalizeMeta(branch));
      if (label !== "any" && !labels.includes(label)) labels.push(label);
    }
    if (labels.length > 0) return labels.join(" | ");
  }
  if (meta.enum !== undefined || meta.const !== undefined) return "enum";
  if (meta.items !== undefined) return "array";
  if (meta.properties !== undefined) return "object";
  return "any";
}

function enumValuesOf(meta: Meta): string[] | undefined {
  const raw = meta.enum !== undefined ? meta.enum : meta.const !== undefined ? [meta.const] : undefined;
  if (!Array.isArray(raw)) return undefined;
  const values = raw.map((value) => formatScalar(value));
  return values.length > 0 ? values : undefined;
}

function constraintsOf(meta: Meta): string[] | undefined {
  const out: string[] = [];
  for (const key of CONSTRAINT_KEYS) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    out.push(`${key}: ${formatScalar(value)}`);
  }
  const extra = meta.additionalProperties;
  if (extra === false) out.push("additionalProperties: false");
  else if (isMeta(extra)) out.push("additionalProperties: object");
  return out.length > 0 ? out : undefined;
}

function childrenOf(meta: Meta, depth: number): SchemaProperty[] | undefined {
  const props = meta.properties;
  if (!isMeta(props)) return undefined;
  const required = Array.isArray(meta.required) ? meta.required : [];
  const requiredSet = new Set(required.filter((x): x is string => typeof x === "string"));
  const children = Object.entries(props)
    .map(([name, value]) => buildProperty(name, value, requiredSet.has(name), depth))
    .sort((a, b) => a.name.localeCompare(b.name));
  return children.length > 0 ? children : undefined;
}

function buildProperty(name: string, value: unknown, required: boolean, depth: number): SchemaProperty {
  const meta = normalizeMeta(isMeta(value) ? value : {});
  const prop: SchemaProperty = { name, type: schemaTypeLabel(meta), required };
  if (typeof meta.description === "string" && meta.description.trim() !== "") prop.description = meta.description;
  const enumValues = enumValuesOf(meta);
  if (enumValues !== undefined) prop.enumValues = enumValues;
  if (meta.default !== undefined) prop.defaultValue = formatScalar(meta.default);
  const constraints = constraintsOf(meta);
  if (constraints !== undefined) prop.constraints = constraints;
  const items = isMeta(meta.items) ? normalizeMeta(meta.items) : null;
  if (items !== null) {
    prop.itemType = schemaTypeLabel(items);
    if (depth < MAX_NEST_DEPTH) {
      const children = childrenOf(items, depth + 1);
      if (children !== undefined) prop.children = children;
    }
  } else if (depth < MAX_NEST_DEPTH) {
    const children = childrenOf(meta, depth + 1);
    if (children !== undefined) prop.children = children;
  }
  return prop;
}

/** Resolve MCP / JSON Schema object that may nest `inputSchema` or composition keywords. */
function resolveSchemaRoot(raw: Meta): Meta | null {
  const nested = raw.inputSchema;
  const root = normalizeMeta(isMeta(nested) ? nested : raw);
  return isMeta(root.properties) ? root : null;
}

/** Best-effort parse of JSON Schema for UI listing. */
export function schemaProperties(schemaJson: string | undefined): SchemaProperty[] {
  if (schemaJson === undefined || schemaJson.trim() === "" || schemaJson.trim() === "{}") return [];
  try {
    const parsed = JSON.parse(schemaJson) as unknown;
    if (!isMeta(parsed)) return [];
    const root = resolveSchemaRoot(parsed);
    if (root === null) return [];
    const required = Array.isArray(root.required) ? root.required : [];
    const requiredSet = new Set(required.filter((x): x is string => typeof x === "string"));
    return Object.entries(root.properties as Meta)
      .map(([name, value]) => buildProperty(name, value, requiredSet.has(name), 1))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** Root schema 显式声明 `additionalProperties: false`（严格模式，多余键会被服务端拒绝）。 */
export function schemaRejectsExtraProps(schemaJson: string | undefined): boolean {
  if (schemaJson === undefined || schemaJson.trim() === "") return false;
  try {
    const parsed = JSON.parse(schemaJson) as unknown;
    if (!isMeta(parsed)) return false;
    const nested = parsed.inputSchema;
    return normalizeMeta(isMeta(nested) ? nested : parsed).additionalProperties === false;
  } catch {
    return false;
  }
}

export function schemaParamPreview(schemaJson: string | undefined, max = 4): string {
  const names = schemaProperties(schemaJson).map((p) => p.name);
  if (names.length === 0) return "";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}
