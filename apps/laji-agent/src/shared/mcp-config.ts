import { validateMcpHttpUrl } from "@laji/client-core/shared/mcp-http-url";

// Text-level editing of `[[mcp.servers]]` entries in the daemon's config.toml.
//
// The daemon owns the file format (`laji_core::config::McpServerConfig`);
// the desktop only appends or replaces one array-of-tables block at a time and
// leaves every other byte alone, so comments and unrelated sections survive. No
// TOML parser is bundled: a block starts at a `[[mcp.servers]]` header and ends
// at the next table header, which is all the daemon's own writer produces.

export interface McpServerForm {
  /** `[A-Za-z0-9_-]+`, unique (daemon validation). */
  name: string;
  /** stdio: executable looked up on the daemon's PATH. */
  command: string;
  args: string[];
  /** Appended to the child environment; `${VAR}` expands from the daemon environment. */
  env: Record<string, string>;
  /** Default side-effect class of the server's tools. */
  kind: "execute" | "write" | "read_only";
  trust_annotations: boolean;
  /** Per `tools/call` timeout in ms; 0 = daemon default (60000). */
  timeout_ms: number;
  /** `stdio` (default) or `http`; http uses `url` instead of `command`. */
  transport: "stdio" | "http";
  url: string;
  /** http transport only; synced from Cursor JSON `headers`. */
  headers: Record<string, string>;
  /** Remote MCP tool names to exclude from Agent registration. */
  disabled_tools: string[];
}

export const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Empty form defaults matching daemon `McpServerConfig` omissions. */
export function defaultMcpServerForm(name = ""): McpServerForm {
  return {
    name,
    command: "",
    args: [],
    env: {},
    kind: "execute",
    trust_annotations: false,
    timeout_ms: 0,
    transport: "stdio",
    url: "",
    headers: {},
    disabled_tools: [],
  };
}

/** Validation mirroring `McpSection::validate`; returns the first problem or null. */
export function validateMcpServerForm(form: McpServerForm): string | null {
  if (!MCP_NAME_PATTERN.test(form.name)) return "name";
  if (form.transport === "http") {
    const urlErr = validateMcpHttpUrl(form.url);
    if (urlErr) return urlErr;
  } else if (form.command.trim() === "") {
    return "command";
  }
  if (!Number.isInteger(form.timeout_ms) || form.timeout_ms < 0) return "timeout_ms";
  for (const key of Object.keys(form.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return "env";
  }
  return null;
}

/** TOML basic string with the escapes the daemon's parser accepts. */
export function tomlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}

/** Render one `[[mcp.servers]]` block (trailing newline included). Defaults are omitted so the file stays short. */
export function renderMcpServerToml(form: McpServerForm): string {
  const lines = ["[[mcp.servers]]", `name = ${tomlString(form.name)}`];
  if (form.transport === "http") {
    lines.push(`transport = "http"`, `url = ${tomlString(form.url.trim())}`);
    const headerKeys = Object.keys(form.headers).sort();
    if (headerKeys.length > 0) {
      lines.push(`headers = { ${headerKeys.map((k) => `${k} = ${tomlString(form.headers[k] ?? "")}`).join(", ")} }`);
    }
  } else {
    lines.push(`command = ${tomlString(form.command.trim())}`);
    if (form.args.length > 0) lines.push(`args = [${form.args.map(tomlString).join(", ")}]`);
  }
  const envKeys = Object.keys(form.env).sort();
  if (envKeys.length > 0) lines.push(`env = { ${envKeys.map((k) => `${k} = ${tomlString(form.env[k] ?? "")}`).join(", ")} }`);
  if (form.kind !== "execute") lines.push(`kind = ${tomlString(form.kind)}`);
  if (form.trust_annotations) lines.push("trust_annotations = true");
  if (form.timeout_ms > 0) lines.push(`timeout_ms = ${form.timeout_ms}`);
  if (form.disabled_tools.length > 0) {
    lines.push(`disabled_tools = [${form.disabled_tools.map(tomlString).join(", ")}]`);
  }
  return `${lines.join("\n")}\n`;
}

interface Block {
  start: number;
  /** Exclusive line index. */
  end: number;
  name: string | null;
}

const HEADER = /^\s*\[\[\s*mcp\.servers\s*\]\]\s*(#.*)?$/;
const ANY_TABLE = /^\s*\[/;
const NAME_LINE = /^\s*name\s*=\s*"((?:[^"\\]|\\.)*)"/;

/** Locate every `[[mcp.servers]]` block in the file text. */
export function findMcpServerBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!HEADER.test(lines[i] ?? "")) continue;
    let end = i + 1;
    let name: string | null = null;
    while (end < lines.length && !ANY_TABLE.test(lines[end] ?? "")) {
      const m = NAME_LINE.exec(lines[end] ?? "");
      if (m && name === null) name = m[1]!.replace(/\\(.)/g, "$1");
      end += 1;
    }
    blocks.push({ start: i, end, name });
    i = end - 1;
  }
  return blocks;
}

export function listMcpServerNames(text: string): string[] {
  return findMcpServerBlocks(text)
    .map((b) => b.name)
    .filter((n): n is string => n !== null);
}

/**
 * Replace the block whose `name` matches `form.name`, or append a new block at
 * the end of the file. Blank lines between blocks are preserved; a missing
 * trailing newline is added so the appended header starts on its own line.
 */
export function upsertMcpServer(text: string, form: McpServerForm): { text: string; replaced: boolean } {
  const rendered = renderMcpServerToml(form);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const existing = findMcpServerBlocks(normalized).find((b) => b.name === form.name);
  let out: string;
  if (existing) {
    // Keep trailing blank lines of the old block outside the replacement so spacing does not drift.
    let end = existing.end;
    while (end > existing.start + 1 && (lines[end - 1] ?? "").trim() === "") end -= 1;
    const before = lines.slice(0, existing.start).join("\n");
    const after = lines.slice(end).join("\n");
    out = `${before}${before === "" ? "" : "\n"}${rendered}${after}`;
  } else {
    const base = normalized === "" ? "" : normalized.endsWith("\n") ? normalized : `${normalized}\n`;
    const separator = base === "" || base.endsWith("\n\n") ? "" : "\n";
    out = `${base}${separator}${rendered}`;
  }
  return { text: eol === "\r\n" ? out.replace(/\n/g, "\r\n") : out, replaced: existing !== undefined };
}

/** Remove the block named `name`; unchanged text when absent. */
export function removeMcpServer(text: string, name: string): { text: string; removed: boolean } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n");
  const block = findMcpServerBlocks(normalized).find((b) => b.name === name);
  if (!block) return { text, removed: false };
  const lines = normalized.split("\n");
  const out = [...lines.slice(0, block.start), ...lines.slice(block.end)].join("\n");
  return { text: eol === "\r\n" ? out.replace(/\n/g, "\r\n") : out, removed: true };
}

function unescapeTomlBasic(s: string): string {
  return s.replace(/\\([\\"nrt])/g, (_, c: string) => {
    switch (c) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return c;
    }
  });
}

function parseQuotedTomlValue(rest: string): string | null {
  const m = /^\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(rest);
  return m ? unescapeTomlBasic(m[1]!) : null;
}

function parseStringArray(rest: string): string[] | null {
  const m = /^\s*=\s*\[(.*)\]\s*(?:#.*)?$/.exec(rest);
  if (!m) return null;
  const inner = m[1]!.trim();
  if (inner === "") return [];
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    if (inner[i] !== '"') return null;
    i += 1;
    let buf = "";
    while (i < inner.length) {
      const ch = inner[i]!;
      if (ch === "\\" && i + 1 < inner.length) {
        buf += ch + inner[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        out.push(unescapeTomlBasic(buf));
        break;
      }
      buf += ch;
      i += 1;
    }
  }
  return out;
}

function parseEnvInlineTable(rest: string): Record<string, string> | null {
  const m = /^\s*=\s*\{/.exec(rest);
  if (!m) return null;
  const inner = readInlineTableBody(rest, m[0].length - 1);
  if (inner === null) return null;
  if (inner.trim() === "") return {};
  const out: Record<string, string> = {};
  const pairRe = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  let hit: RegExpExecArray | null;
  while ((hit = pairRe.exec(inner)) !== null) {
    out[hit[1]!] = unescapeTomlBasic(hit[2]!);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Body of the inline table starting at `open` (index of `{`), quote-aware so `"${VAR}"` values do
 * not terminate the table early. Returns null when the table is unterminated or has trailing junk.
 */
function readInlineTableBody(rest: string, open: number): string | null {
  let inString = false;
  let escaped = false;
  for (let i = open + 1; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (ch !== "}" || inString) continue;
    const tail = rest.slice(i + 1).trim();
    if (tail !== "" && !tail.startsWith("#")) return null;
    return rest.slice(open + 1, i);
  }
  return null;
}

/** Parse one `[[mcp.servers]]` block (header line excluded) into a form. */
export function parseMcpServerBlockLines(lines: string[]): McpServerForm | null {
  const form = defaultMcpServerForm();
  let gotName = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const rest = kv[2]!;
    switch (key) {
      case "name": {
        const v = parseQuotedTomlValue(rest);
        if (v !== null) {
          form.name = v;
          gotName = true;
        }
        break;
      }
      case "command": {
        const v = parseQuotedTomlValue(rest);
        if (v !== null) form.command = v;
        break;
      }
      case "args": {
        const v = parseStringArray(rest);
        if (v !== null) form.args = v;
        break;
      }
      case "env": {
        const v = parseEnvInlineTable(rest);
        if (v !== null) form.env = v;
        break;
      }
      case "kind": {
        const v = parseQuotedTomlValue(rest);
        if (v === "execute" || v === "write" || v === "read_only") form.kind = v;
        break;
      }
      case "transport": {
        const v = parseQuotedTomlValue(rest);
        if (v === "stdio" || v === "http") form.transport = v;
        break;
      }
      case "url": {
        const v = parseQuotedTomlValue(rest);
        if (v !== null) form.url = v;
        break;
      }
      case "headers": {
        const v = parseEnvInlineTable(rest);
        if (v !== null) form.headers = v;
        break;
      }
      case "trust_annotations": {
        if (/^\s*=\s*true\s*(?:#.*)?$/.test(rest)) form.trust_annotations = true;
        else if (/^\s*=\s*false\s*(?:#.*)?$/.test(rest)) form.trust_annotations = false;
        break;
      }
      case "timeout_ms": {
        const n = /^\s*=\s*(\d+)\s*(?:#.*)?$/.exec(rest);
        if (n) form.timeout_ms = Number(n[1]);
        break;
      }
      case "disabled_tools": {
        const v = parseStringArray(rest);
        if (v !== null) form.disabled_tools = v;
        break;
      }
      default:
        break;
    }
  }
  return gotName ? form : null;
}

/** Load a server definition from daemon config text by block `name`. */
export function parseMcpServerFromConfig(text: string, name: string): McpServerForm | null {
  const normalized = text.replace(/\r\n/g, "\n");
  const block = findMcpServerBlocks(normalized).find((b) => b.name === name);
  if (!block) return null;
  const lines = normalized.split("\n").slice(block.start + 1, block.end);
  return parseMcpServerBlockLines(lines);
}
