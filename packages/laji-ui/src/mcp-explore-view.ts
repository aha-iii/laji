/** Parse MCP tool arguments and results for structured activity-stream display. */

export type McpArgRow = { key: string; value: string };

export type McpArgsView = {
  primary: McpArgRow[];
  rest: McpArgRow[];
};

export type McpEntityTable = {
  entityType: string;
  shown: number;
  total?: number;
  columns: string[];
  rows: string[][];
};

export type McpOutputView =
  | { kind: "error"; message: string; code?: string | number }
  | { kind: "entities"; table: McpEntityTable; raw: string }
  | { kind: "json"; summary?: string; raw: string }
  | { kind: "text"; text: string };

const IMPORTANT_ARG_KEYS =
  /^(query|q|search|filter|keyword|entity|entityname|entitytype|id|name|text|condition|where|select|pageindex|pagesize|paging|top|limit)$/i;

const PREFERRED_ENTITY_COLS = [
  "name",
  "title",
  "subject",
  "ticketnumber",
  "status",
  "statecode",
  "createdon",
  "modifiedon",
];

function formatArgValue(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function isDefaultArgValue(v: unknown): boolean {
  return v === false || v === 0 || v === "" || v === null;
}

function isImportantArg(key: string, value: unknown): boolean {
  if (IMPORTANT_ARG_KEYS.test(key)) return true;
  return !isDefaultArgValue(value);
}

export function parseMcpArgsView(argumentsJson: string | undefined): McpArgsView | null {
  const raw = argumentsJson?.trim();
  if (!raw || raw === "{}") return null;
  let parsed: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    parsed = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const entries = Object.entries(parsed).map(([key, value]) => ({
    key,
    value: formatArgValue(value),
  }));
  if (entries.length === 0) return null;
  const primary: McpArgRow[] = [];
  const rest: McpArgRow[] = [];
  for (const row of entries) {
    const val = parsed[row.key];
    if (isImportantArg(row.key, val)) primary.push(row);
    else rest.push(row);
  }
  return { primary, rest };
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "—";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  const t = s.trim();
  if (t === "") return "—";
  return t.length > 56 ? `${t.slice(0, 53)}…` : t;
}

function pickEntityColumns(entities: Record<string, unknown>[]): string[] {
  const keys = new Set<string>();
  for (const e of entities) {
    for (const k of Object.keys(e)) {
      if (!k.startsWith("$")) keys.add(k);
    }
  }
  const all = [...keys];
  const preferred = PREFERRED_ENTITY_COLS.filter((c) => keys.has(c));
  const idCols = all.filter((k) => /id$/i.test(k) && !preferred.includes(k)).slice(0, 2);
  const rest = all.filter((k) => !preferred.includes(k) && !idCols.includes(k));
  return [...preferred, ...idCols, ...rest].slice(0, 5);
}

function entityTypeFrom(entities: Record<string, unknown>[], envelope: Record<string, unknown>): string {
  const fromEntity = entities[0]?.["$logicalname"];
  if (typeof fromEntity === "string" && fromEntity.trim()) return fromEntity.trim();
  const data = envelope.Data as Record<string, unknown> | undefined;
  const name = data?.EntityName ?? envelope.EntityName;
  if (typeof name === "string" && name.trim()) return name.trim();
  return "record";
}

function unwrapResultRoot(root: Record<string, unknown>): Record<string, unknown> | null {
  const result = root.result;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return root;
}

export function parseMcpOutputView(output: string): McpOutputView {
  const trimmed = output.trim();
  if (!trimmed) return { kind: "text", text: "" };

  try {
    const root = JSON.parse(trimmed) as Record<string, unknown>;
    if (root.success === false) {
      const msg =
        (typeof root.message === "string" && root.message) ||
        (typeof root.error === "string" && root.error) ||
        "Request failed";
      return { kind: "error", message: msg };
    }

    const envelope = unwrapResultRoot(root);
    if (!envelope) return { kind: "json", raw: trimmed };

    const code = envelope.ErrorCode;
    if (typeof code === "number" && code !== 0) {
      const msg =
        (typeof envelope.Message === "string" && envelope.Message) ||
        (typeof envelope.message === "string" && envelope.message) ||
        `ErrorCode ${code}`;
      return { kind: "error", message: msg, code };
    }

    const data = (envelope.Data ?? envelope) as Record<string, unknown>;
    const entitiesRaw = data.Entities ?? envelope.Entities;
    if (Array.isArray(entitiesRaw)) {
      const entities = entitiesRaw.filter(
        (e): e is Record<string, unknown> => e !== null && typeof e === "object" && !Array.isArray(e),
      );
      const total =
        typeof data.TotalRecordCount === "number"
          ? data.TotalRecordCount
          : typeof envelope.TotalRecordCount === "number"
            ? envelope.TotalRecordCount
            : undefined;
      const entityType = entityTypeFrom(entities, data);
      if (entities.length === 0) {
        return {
          kind: "json",
          summary: "0",
          raw: trimmed,
        };
      }
      const columns = pickEntityColumns(entities);
      const rows = entities.map((e) => columns.map((c) => cellText(e[c])));
      return {
        kind: "entities",
        table: {
          entityType,
          shown: entities.length,
          total,
          columns,
          rows,
        },
        raw: trimmed,
      };
    }

    return { kind: "json", raw: trimmed };
  } catch {
    return { kind: "text", text: trimmed.length > 12_000 ? `${trimmed.slice(0, 12_000)}\n…` : trimmed };
  }
}

/** One-line chips for collapsed args summary. */
export function mcpArgsSummaryChips(view: McpArgsView, max = 4): string[] {
  const rows = view.primary.length > 0 ? view.primary : view.rest;
  return rows.slice(0, max).map((r) => `${r.key}=${r.value}`);
}
