// Cursor-compatible MCP JSON (`mcp.json` / single-server edit snippets).
// Converted to daemon `[[mcp.servers]]` blocks when a connector is enabled.

import type { McpServerForm } from "./mcp-config";
import { MCP_NAME_PATTERN, defaultMcpServerForm, validateMcpServerForm } from "./mcp-config";

/** One entry under `mcpServers` in Cursor `mcp.json`. */
export interface CursorMcpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** When true the entry is kept in mcp-custom.json but not synced to config.toml. */
  disabled?: boolean;
}

export interface CursorMcpDocument {
  mcpServers: Record<string, CursorMcpServerEntry>;
}

export function emptyCursorDocument(): CursorMcpDocument {
  return { mcpServers: {} };
}

export function newServerJsonTemplate(): string {
  return formatSingleServerJson("my-mcp-server", {
    url: "http://127.0.0.1:8080/mcp",
  });
}

/** Pretty JSON for one server — the edit dialog body (Cursor snippet shape). */
export function formatSingleServerJson(name: string, entry: CursorMcpServerEntry): string {
  return `${JSON.stringify({ [name]: entry }, null, 2)}\n`;
}

export function parseSingleServerJson(text: string): { name: string; entry: CursorMcpServerEntry } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON must be an object with one server key");
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 1) {
    throw new Error(`expected exactly one server key, got ${keys.length}`);
  }
  const name = keys[0]!;
  if (!MCP_NAME_PATTERN.test(name)) {
    throw new Error(`server name "${name}" must match [A-Za-z0-9_-]+`);
  }
  const raw = (parsed as Record<string, unknown>)[name];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`value for "${name}" must be an object`);
  }
  return { name, entry: normalizeCursorEntry(raw as Record<string, unknown>) };
}

function normalizeCursorEntry(raw: Record<string, unknown>): CursorMcpServerEntry {
  const entry: CursorMcpServerEntry = {};
  if (typeof raw.command === "string") entry.command = raw.command;
  if (Array.isArray(raw.args)) {
    entry.args = raw.args.filter((a): a is string => typeof a === "string");
  }
  if (raw.env !== null && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof v === "string") env[k] = v;
    }
    if (Object.keys(env).length > 0) entry.env = env;
  }
  if (typeof raw.url === "string") entry.url = raw.url;
  if (raw.headers !== null && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
    if (Object.keys(headers).length > 0) entry.headers = headers;
  }
  if (raw.disabled === true) entry.disabled = true;
  if (!entry.url && !entry.command) {
    throw new Error("entry must include url (HTTP) or command (stdio)");
  }
  return entry;
}

export function cursorEntryToForm(name: string, entry: CursorMcpServerEntry): McpServerForm {
  const form = defaultMcpServerForm(name);
  if (entry.url && entry.url.trim() !== "") {
    form.transport = "http";
    form.url = entry.url.trim();
    form.headers = entry.headers ?? {};
  } else {
    form.transport = "stdio";
    form.command = entry.command ?? "";
    form.args = entry.args ?? [];
    form.env = entry.env ?? {};
  }
  return form;
}

export function formToCursorEntry(form: McpServerForm, disabled = false): CursorMcpServerEntry {
  const entry: CursorMcpServerEntry = {};
  if (form.transport === "http") {
    entry.url = form.url.trim();
    if (Object.keys(form.headers).length > 0) entry.headers = { ...form.headers };
  } else {
    entry.command = form.command.trim();
    if (form.args.length > 0) entry.args = [...form.args];
    if (Object.keys(form.env).length > 0) entry.env = { ...form.env };
  }
  if (disabled) entry.disabled = true;
  return entry;
}

/** Validate an enabled entry before writing config.toml. */
export function validateEnabledCursorEntry(name: string, entry: CursorMcpServerEntry): string | null {
  return validateMcpServerForm(cursorEntryToForm(name, entry));
}

export function endpointSummary(entry: CursorMcpServerEntry): string {
  if (entry.url?.trim()) return entry.url.trim();
  const parts = [entry.command ?? ""];
  if (entry.args?.length) parts.push(...entry.args.slice(0, 3));
  return parts.join(" ").trim();
}

export function summarizeCursorEntry(entry: CursorMcpServerEntry): string {
  return endpointSummary(entry);
}
