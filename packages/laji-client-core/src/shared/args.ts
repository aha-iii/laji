// Tool argument summaries for cards and notifications. Port of the CLI's
// `render::summarize_args`; keep the two in sync when builtin tool schemas change.

/** Map vendor wire names (`builtin__grep`) back to internal ids (`builtin:grep`). */
export function normalizeWireToolName(toolName: string): string {
  if (toolName.startsWith("builtin:")) return toolName;
  if (toolName.startsWith("builtin__")) {
    return `builtin:${toolName.slice("builtin__".length)}`;
  }
  if (toolName.startsWith("builtin_")) {
    return `builtin:${toolName.slice("builtin_".length)}`;
  }
  return COMPOSER_WIRE_ALIASES[toolName] ?? toolName;
}

export function toolShortName(toolName: string): string {
  const internal = normalizeWireToolName(toolName);
  return internal.startsWith("builtin:") ? internal.slice("builtin:".length) : internal;
}

/** Chip / timeline label: strip `builtin:` and `mcp:server:` prefixes. */
export function timelineToolLabel(toolName: string): string {
  const parts = mcpToolParts(toolName);
  if (parts) return parts.tool;
  const internal = normalizeWireToolName(toolName);
  if (internal.startsWith("builtin:")) return internal.slice("builtin:".length);
  return internal;
}

/**
 * Human-facing label: the i18n display name for known builtins, otherwise the raw short name
 * (MCP tools, unknown builtins). `t` is optional so non-UI callers keep the raw label.
 */
export function toolDisplayLabel(toolName: string, t?: (key: ToolLabelKey) => string): string {
  const key = toolLabelKey(toolName);
  if (key && t) return t(key);
  return timelineToolLabel(toolName);
}

/** Parse `mcp:<server>:<tool>` into server + local tool name. */
export function mcpToolParts(toolName: string): { server: string; tool: string } | null {
  const internal = normalizeWireToolName(toolName);
  if (!internal.startsWith("mcp:")) return null;
  const rest = internal.slice("mcp:".length);
  const sep = rest.lastIndexOf(":");
  if (sep < 0) return { server: "", tool: rest };
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 1) };
}

/** `[permissions].allow` 里代表「信任这台 MCP 的全部工具」的那条规则。 */
export function mcpTrustRule(server: string): string {
  return `tool:mcp:${server}:*`;
}

/** Collapse to a single line and cap at `maxChars` code points, appending `…` when cut. */
export function truncate(s: string, maxChars: number): string {
  const single = s.replace(/\r?\n/g, " ");
  const chars = Array.from(single);
  if (chars.length <= maxChars) {
    return single;
  }
  return chars.slice(0, maxChars).join("") + "…";
}

export function parseArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(argumentsJson);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(v: Record<string, unknown>, key: string): string | undefined {
  const x = v[key];
  return typeof x === "string" ? x : undefined;
}

/** File-oriented tool args: `path` plus common provider aliases. */
function filePathFromArgs(v: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file_path", "filePath", "target_file", "target", "file"] as const) {
    const s = str(v, key)?.trim();
    if (s) return s;
  }
  return undefined;
}

/** Composer / cursor-inference-proxy wire names → internal builtin tool ids. */
const COMPOSER_WIRE_ALIASES: Record<string, string> = {
  read: "builtin:read_file",
  ls: "builtin:list_dir",
  glob: "builtin:glob",
  grep: "builtin:grep",
  write: "builtin:write_file",
  edit: "builtin:apply_patch",
  edit_files: "builtin:edit_files",
  delete: "builtin:delete_file",
  rename: "builtin:rename_file",
  shell: "builtin:run_terminal",
};

/** i18n key (in `@laji/ui`'s catalogue) of the human-facing label for an internal tool id. */
export type ToolLabelKey =
  | "toolName.list_dir"
  | "toolName.glob"
  | "toolName.grep"
  | "toolName.read_file"
  | "toolName.read_tool_artifact"
  | "toolName.edit_notebook"
  | "toolName.web_search"
  | "toolName.web_fetch"
  | "toolName.browser"
  | "toolName.apply_patch"
  | "toolName.edit_files"
  | "toolName.write_file"
  | "toolName.delete_file"
  | "toolName.rename_file"
  | "toolName.generate_image"
  | "toolName.run_terminal"
  | "toolName.read_cleared_result";

/**
 * Display-name key for a builtin tool, or `null` when the raw short name should be shown
 * (MCP tools and unknown / future builtins). Wire names stay untouched — this only affects UI text.
 */
export function toolLabelKey(toolName: string): ToolLabelKey | null {
  const internal = normalizeWireToolName(toolName);
  if (internal.startsWith("mcp:")) return null;
  const short = toolShortName(internal);
  return short in TOOL_LABEL_KEYS ? TOOL_LABEL_KEYS[short]! : null;
}

const TOOL_LABEL_KEYS: Record<string, ToolLabelKey> = {
  list_dir: "toolName.list_dir",
  glob: "toolName.glob",
  grep: "toolName.grep",
  read_file: "toolName.read_file",
  read_tool_artifact: "toolName.read_tool_artifact",
  edit_notebook: "toolName.edit_notebook",
  web_search: "toolName.web_search",
  web_fetch: "toolName.web_fetch",
  browser_navigate: "toolName.browser",
  browser_snapshot: "toolName.browser",
  browser_click: "toolName.browser",
  browser_type: "toolName.browser",
  apply_patch: "toolName.apply_patch",
  edit_files: "toolName.edit_files",
  write_file: "toolName.write_file",
  delete_file: "toolName.delete_file",
  rename_file: "toolName.rename_file",
  generate_image: "toolName.generate_image",
  run_terminal: "toolName.run_terminal",
  // 上下文闸门的「取回」工具（`laji-runtime::context_gates`）。客户端这几张表
  // 曾完全没登记它，导致行上只剩原始短名 + 裸 JSON 参数。
  read_cleared_result: "toolName.read_cleared_result",
};

function normalizeToolName(toolName: string): string {
  return normalizeWireToolName(toolName);
}

/** One-line description: shell → command, file tools → path, search → pattern, else compact JSON. */
export function summarizeArgs(toolName: string, argumentsJson: string): string {
  const v = parseArgs(argumentsJson);
  if (!v) {
    return truncate(argumentsJson, 160);
  }
  switch (normalizeToolName(toolName)) {
    case "builtin:run_terminal":
      return str(v, "command") ?? "";
    case "builtin:read_file":
      return filePathFromArgs(v) ?? "";
    case "builtin:write_file":
    case "builtin:apply_patch":
    case "builtin:delete_file":
    case "builtin:list_dir": {
      let s = filePathFromArgs(v) ?? ".";
      const hunks = v["hunks"];
      if (Array.isArray(hunks)) {
        s += ` (${hunks.length} hunk${hunks.length === 1 ? "" : "s"})`;
      }
      return s;
    }
    case "builtin:rename_file":
      return `${str(v, "from") ?? "?"} -> ${str(v, "to") ?? "?"}`;
    case "builtin:edit_files": {
      const ops = v["ops"];
      if (!Array.isArray(ops)) return truncate(JSON.stringify(v), 160);
      const parts: string[] = [];
      for (const op of ops) {
        if (op === null || typeof op !== "object") continue;
        const rec = op as Record<string, unknown>;
        const kind = str(rec, "op") ?? "?";
        if (kind === "rename") {
          parts.push(`${str(rec, "from") ?? "?"} -> ${str(rec, "to") ?? "?"}`);
        } else {
          parts.push(`${kind} ${str(rec, "path") ?? "?"}`);
        }
        if (parts.length >= 5) break;
      }
      const total = ops.length;
      let s = parts.join(", ");
      if (total > 5) s += ` … (${total} ops)`;
      return s;
    }
    case "builtin:grep":
    case "builtin:glob": {
      let s = str(v, "pattern") ?? "";
      const g = str(v, "glob");
      if (g) s += `  glob=${g}`;
      const p = str(v, "path");
      if (p) s += `  in ${p}`;
      return s;
    }
    case "builtin:web_search":
      return str(v, "query") ?? "";
    case "builtin:web_fetch":
    case "builtin:browser_navigate":
      return displayWebUrl(str(v, "url") ?? "");
    case "builtin:browser_snapshot":
      return "page snapshot";
    case "builtin:browser_click":
      return str(v, "selector") ?? str(v, "ref") ?? "";
    case "builtin:browser_type":
      return str(v, "text") ?? "";
    case "builtin:read_lints":
    case "builtin:fix_lints":
      return str(v, "path") ?? "workspace";
    case "builtin:generate_image":
      return truncate(str(v, "description") ?? str(v, "prompt") ?? "", 80);
    case "builtin:edit_notebook":
      return str(v, "path") ?? "";
    // 取回：`call_id` 是「取回哪一次调用的输出」，也就是这一行唯一有用的锚点。
    case "builtin:read_cleared_result":
      return str(v, "call_id") ?? "";
    default:
      return truncate(JSON.stringify(v), 160);
  }
}

/** Hostname (+ truncated path) for stream labels; falls back to raw URL on parse failure. */
export function displayWebUrl(url: string, maxChars = 48): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    let s = u.hostname;
    if (u.pathname && u.pathname !== "/") {
      const path = u.pathname.length > 24 ? u.pathname.slice(0, 24) + "…" : u.pathname;
      s += path;
    }
    return truncate(s, maxChars);
  } catch {
    return truncate(trimmed, maxChars);
  }
}

/** Paths touched by a write tool (one path for single-file tools; all ops for edit_files). */
export function listWriteToolPaths(toolName: string, argumentsJson: string): string[] {
  const v = parseArgs(argumentsJson);
  if (!v) return [];
  switch (normalizeToolName(toolName)) {
    case "builtin:write_file":
    case "builtin:apply_patch":
    case "builtin:delete_file": {
      const p = str(v, "path");
      return p ? [p] : [];
    }
    case "builtin:rename_file": {
      const to = str(v, "to");
      return to ? [to] : [];
    }
    case "builtin:edit_files": {
      const ops = v["ops"];
      if (!Array.isArray(ops)) return [];
      const paths: string[] = [];
      for (const op of ops) {
        if (op === null || typeof op !== "object") continue;
        const rec = op as Record<string, unknown>;
        const kind = str(rec, "op");
        if ((kind === "replace" || kind === "create" || kind === "delete") && str(rec, "path")) {
          paths.push(str(rec, "path")!);
        } else if (kind === "rename" && str(rec, "to")) {
          paths.push(str(rec, "to")!);
        }
      }
      return paths;
    }
    default:
      return [];
  }
}

/** Workspace-relative Side spill artifacts (MCP/shell/web large output). */
export const TOOL_RESULTS_SUBDIR = ".laji/tool-results";
export const LEGACY_TOOL_RESULTS_SUBDIR = ".nerve/tool-results";

export function isToolResultsArtifactPath(path: string | undefined): boolean {
  if (!path?.trim()) return false;
  const norm = path.replace(/\\/g, "/");
  return (
    norm.includes(`${TOOL_RESULTS_SUBDIR}/`) || norm.includes(`${LEGACY_TOOL_RESULTS_SUBDIR}/`)
  );
}

/** Path argument for file-oriented tools (used to open the file / build a diff title). */
export function toolTargetPath(toolName: string, argumentsJson: string): string | undefined {
  const writePaths = listWriteToolPaths(toolName, argumentsJson);
  if (writePaths.length > 0) return writePaths[0];
  const v = parseArgs(argumentsJson);
  if (!v) return undefined;
  switch (normalizeToolName(toolName)) {
    case "builtin:read_file":
    case "builtin:list_dir":
    case "builtin:read_lints":
    case "builtin:fix_lints":
    case "builtin:edit_notebook":
    case "builtin:read_tool_artifact":
      return filePathFromArgs(v);
    default:
      return undefined;
  }
}

export type ToolCategory = "shell" | "write" | "read" | "search" | "mcp" | "other";

export function toolCategory(toolName: string): ToolCategory {
  switch (normalizeToolName(toolName)) {
    case "builtin:run_terminal":
      return "shell";
    case "builtin:write_file":
    case "builtin:apply_patch":
    case "builtin:edit_files":
    case "builtin:delete_file":
    case "builtin:rename_file":
      return "write";
    case "builtin:read_file":
    case "builtin:list_dir":
      return "read";
    case "builtin:grep":
    case "builtin:glob":
    case "builtin:web_search":
    case "builtin:web_fetch":
    case "builtin:browser_navigate":
    case "builtin:browser_snapshot":
    case "builtin:browser_click":
    case "builtin:browser_type":
      return "search";
    case "builtin:read_lints":
    case "builtin:fix_lints":
    case "builtin:read_tool_artifact":
      return "read";
    case "builtin:edit_notebook":
      return "write";
    default:
      return toolName.startsWith("mcp:") ? "mcp" : "other";
  }
}
