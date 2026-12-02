// exploreStepView：把 grep/read/glob 等 explore 类 tool 行解析为 ExploreStepView（verb + 可点击路径），供 ExploreStepLine 渲染。
// 本行以上为图标标记：glob/grep/shell/edit 四步验收注释（新增，勿删）。
// Activity Stream QA: glob / grep / shell / edit 四步验收标记 — 请勿删除
/** 这里是注释1111 */
import {
  isToolResultsArtifactPath,
  mcpToolParts,
  parseArgs,
  summarizeArgs,
  toolDisplayLabel,
  toolCategory,
  toolShortName,
  toolTargetPath,
} from "@laji/client-core/shared/args";
import type { StreamLineData } from "./activity-stream-group";
import type { ToolItem } from "@laji/client-core/shared/model";
import { sideResultHarnessFields } from "./side-result-display";

/** Structured explore row for Cursor-style clickable file links. */
export interface ExploreStepView {
  verb: string;
  openPath?: string;
  fileName?: string;
  tail?: string;
  live: boolean;
}

export interface GrepHit {
  path: string;
  line: number;
  text: string;
}

/** Ripgrep-style `path:line:text` rows from `builtin:grep` output. */
export function parseGrepOutput(output: string, limit = 24): GrepHit[] {
  const out: GrepHit[] = [];
  for (const row of output.split(/\r?\n/)) {
    const trimmed = row.trimEnd();
    if (!trimmed) continue;
    const m = trimmed.match(/^(.+?):(\d+):(.*)$/);
    if (!m) continue;
    out.push({ path: m[1]!.replace(/\\/g, "/"), line: Number(m[2]), text: m[3] ?? "" });
    if (out.length >= limit) break;
  }
  return out;
}

/** Glob: one path per line. */
export function parsePathListOutput(output: string, limit = 16): string[] {
  const out: string[] = [];
  for (const row of output.split(/\r?\n/)) {
    const trimmed = row.trim();
    if (!trimmed || trimmed.startsWith("(")) continue;
    const path = trimmed.split(":")[0]?.trim();
    if (path && (path.includes("/") || path.includes("\\") || path.includes("."))) {
      out.push(path.replace(/\\/g, "/"));
    } else if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      out.push(trimmed.replace(/\\/g, "/"));
    }
    if (out.length >= limit) break;
  }
  return out;
}

export function isReadExploreLine(line: StreamLineData): boolean {
  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return false;
  return toolCategory(line.tool.toolName) === "read";
}

/**
 * 上下文闸的「取回」工具（`laji-runtime::context_gates`）：`builtin:read_cleared_result`。
 *
 * 它的入参里只有 `call_id`（外加返回体长度），通用兜底行拿不到可读的名字与 meta。
 * 因此行展示模型统一收在 `gate-pull-display.ts`，这里只留「是不是这个工具」的判定，
 * 给 `ActivityStreamFeed` 分流用。
 */
export function isGatePullTool(toolName: string): boolean {
  return toolShortName(toolName) === "read_cleared_result";
}

export function isMcpExploreLine(line: StreamLineData): boolean {
  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return false;
  return toolCategory(line.tool.toolName) === "mcp";
}

export type ExploreStepKindTag = "mcp" | "skill" | "tool";

/** Flat color tag + verb/name/meta row for explore timeline (see stream-tool-call-badges prototype). */
export interface ExploreStepKindRow {
  kind: ExploreStepKindTag;
  verb: string;
  name: string;
  meta?: string;
}

function exploreStepKindPlain(row: ExploreStepKindRow): string {
  return row.meta ? `${row.verb} ${row.name} · ${row.meta}` : `${row.verb} ${row.name}`;
}

/** Structured headline for MCP / skill / builtin tool explore rows; null → legacy label. */
export function exploreStepKindRow(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
  opts?: { priorTools?: readonly ToolItem[] },
): ExploreStepKindRow | null {
  if (line.kind !== "tool-running" && line.kind !== "tool-plain") return null;
  const live = line.kind === "tool-running";
  const tool = line.tool;
  const cat = toolCategory(tool.toolName);

  if (cat === "mcp") {
    const parts = mcpToolParts(tool.toolName);
    const name = parts?.tool ?? toolDisplayLabel(tool.toolName, t);
    const server = parts?.server?.trim();
    return {
      kind: "mcp",
      verb: live ? t("stream.exploreMcpUsing") : t("stream.exploreMcpUsed"),
      name,
      meta: server || undefined,
    };
  }

  if (cat === "read") {
    if (toolShortName(tool.toolName) === "read_tool_artifact") {
      const fields = sideResultHarnessFields(tool, opts?.priorTools, t);
      return {
        kind: "tool",
        verb: live ? t("stream.sideResultReadingVerb") : t("stream.sideResultReadVerb"),
        name: fields.name,
        meta: fields.meta,
      };
    }
    const readPath = exploreReadPathForLine(line);
    if (readPath) {
      const skillLabel = skillExploreName(readPath);
      if (skillLabel) {
        return {
          kind: "skill",
          verb: live ? t("stream.exploreSkillUsing") : t("stream.exploreSkillUsed"),
          name: skillLabel,
        };
      }
      const fileName = basename(readPath) || readPath;
      return {
        kind: "tool",
        verb: live ? t("stream.exploreReadingVerb") : t("stream.exploreReadVerb"),
        name: fileName,
        meta: readLineRange(tool) ?? undefined,
      };
    }
    if (live) {
      const rawHint =
        truncate(summarizeArgs(tool.toolName, tool.argumentsJson), 96) ||
        line.detail?.trim() ||
        "";
      const hint = usableReadPath(rawHint) ? rawHint : "";
      return {
        kind: "tool",
        verb: t("stream.exploreReadingVerb"),
        name: hint,
        meta: readLineRange(tool) ?? undefined,
      };
    }
  }

  if (cat === "search") {
    const short = toolShortName(tool.toolName);
    if (short === "web_search" || short === "web_fetch") {
      const detail = webExploreDetail(line);
      const primaryRaw =
        short === "web_search" ? detail?.query ?? "" : detail?.url ?? "";
      const primary = primaryRaw.trim();
      const verb =
        short === "web_search"
          ? live
            ? t("stream.exploreWebVerbSearching")
            : t("stream.exploreWebVerbSearch")
          : live
            ? t("stream.exploreWebVerbFetching")
            : t("stream.exploreWebVerbFetch");
      return {
        kind: "tool",
        verb,
        name: primary || (live ? t("stream.exploreWebTargetPending") : short),
      };
    }
    if (short === "grep" || short === "glob") {
      const isGlob = short === "glob";
      const args = parseArgs(tool.argumentsJson);
      const raw =
        (args && typeof args.pattern === "string" ? args.pattern : "") ||
        (args && typeof args.glob === "string" ? args.glob : "") ||
        line.detail?.trim() ||
        "";
      return {
        kind: "tool",
        verb: live
          ? t(isGlob ? "stream.exploreGlobbingVerb" : "stream.exploreGreppingVerb")
          : t(isGlob ? "stream.exploreGlobVerb" : "stream.exploreGreppedVerb"),
        name: raw || short,
      };
    }
    const builtin = toolDisplayLabel(tool.toolName, t);
    const meta = line.detail?.trim() || undefined;
    return {
      kind: "tool",
      verb: live ? t("stream.exploreToolUsing") : t("stream.exploreToolUsed"),
      name: builtin,
      meta,
    };
  }

  if (cat === "other") {
    return {
      kind: "tool",
      verb: live ? t("stream.exploreToolUsing") : t("stream.exploreToolUsed"),
      name: toolDisplayLabel(tool.toolName, t),
      meta: line.detail?.trim() || undefined,
    };
  }

  return null;
}

export function exploreStepKindTagLabel(kind: ExploreStepKindTag): string {
  if (kind === "mcp") return "MCP";
  if (kind === "skill") return "Skill";
  return "Tool";
}

const SKILL_PACK_NAME_RE = /^[a-z][a-z0-9-]*$/;

/** `skills/{name}/…` under `.cursor/`, `.agents/`, or global install root. */
const SKILL_PACK_PATH_RE =
  /(?:^|\/)(?:(?:\.cursor|\.agents)\/)?skills\/([a-z][a-z0-9-]*)(?:\/(.*))?$/i;

export interface SkillPackPathInfo {
  skillName: string;
  rel?: string;
  isEntry: boolean;
}

/** Parse any path inside a skill pack directory. */
export function skillPackInfoFromPath(filePath: string): SkillPackPathInfo | null {
  const norm = filePath.replace(/\\/g, "/");
  const m = norm.match(SKILL_PACK_PATH_RE);
  if (m) {
    const name = m[1]!.toLowerCase();
    if (!SKILL_PACK_NAME_RE.test(name)) return null;
    const rel = (m[2] ?? "").replace(/\/$/, "");
    const isEntry = rel === "" || rel.toUpperCase() === "SKILL.MD";
    return { skillName: name, rel: rel || undefined, isEntry };
  }
  const fallback = norm.match(/\/([a-z][a-z0-9-]*)\/SKILL\.md$/i);
  if (!fallback) return null;
  const name = fallback[1]!.toLowerCase();
  if (!SKILL_PACK_NAME_RE.test(name) || name === "skills") return null;
  return { skillName: name, isEntry: true };
}

/**
 * Skill pack entry path: `.../skills/{name}/SKILL.md` (also `.cursor/` / `.agents/` roots).
 * Returns the skill directory name when matched.
 */
export function skillNameFromSkillMdPath(filePath: string): string | null {
  const info = skillPackInfoFromPath(filePath);
  return info?.isEntry ? info.skillName : null;
}

/** Harness 行上的技能名：包入口用包名；包内其它文件仍露出包名，避免 Skill · 空着。 */
export function skillExploreName(filePath: string): string | null {
  const info = skillPackInfoFromPath(filePath);
  if (info?.skillName) return info.skillName;
  return skillNameFromSkillMdPath(filePath);
}

export function isSearchExploreLine(line: StreamLineData): boolean {
  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return false;
  const cat = toolCategory(line.tool.toolName);
  return cat === "search" || cat === "mcp";
}

export function isWebExploreLine(line: StreamLineData): boolean {
  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return false;
  const name = toolShortName(line.tool.toolName);
  return name === "web_search" || name === "web_fetch";
}

/** Workspace path for read/list explore rows — args first, not tool output. */
export function exploreReadPathForLine(line: StreamLineData): string | undefined {
  if (line.kind !== "tool-running" && line.kind !== "tool-plain") return undefined;
  if (toolShortName(line.tool.toolName) === "read_tool_artifact") return undefined;
  if (usableReadPath(line.path)) {
    const p = line.path!.replace(/\\/g, "/");
    if (isToolResultsArtifactPath(p)) return undefined;
    return p;
  }
  const fromArgs = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
  if (usableReadPath(fromArgs) && !isToolResultsArtifactPath(fromArgs)) return fromArgs!.replace(/\\/g, "/");
  const detail = line.detail?.trim();
  if (detail && !detail.startsWith("{") && !detail.includes("\n") && usableReadPath(detail)) {
    return detail.replace(/\\/g, "/");
  }
  return undefined;
}

/** `summarizeArgs` 在缺 path 时会回落成 `.`，不能当成文件名。 */
function usableReadPath(p: string | undefined): boolean {
  const t = p?.trim() ?? "";
  return t !== "" && t !== "." && t !== "./" && t !== ".\\";
}

/** One row from `builtin:web_search` markdown output. */
export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** Cursor-style expandable body: query / URL + parsed source cards or page excerpt. */
export interface WebExploreDetail {
  query?: string;
  url?: string;
  searchHits?: WebSearchHit[];
  fetchExcerpt?: string;
  /** Unparsed tool output when structured parse yields nothing. */
  rawOutput?: string;
}

/** Parse `# Web search: …` + numbered `**title**` / `URL:` blocks from web_search output. */
export function parseWebSearchOutput(output: string, limit = 12): WebSearchHit[] {
  const out: WebSearchHit[] = [];
  let body = output.trim();
  if (!body) return out;
  body = body.replace(/^#\s+Web search:.*(?:\r?\n|$)/m, "").trim();
  if (!body) return out;

  const chunks = body.split(/\n(?=\d+\.\s+\*\*)/);
  for (const chunk of chunks) {
    if (out.length >= limit) break;
    const lines = chunk
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const head = lines[0]!.match(/^(\d+)\.\s+\*\*(.+?)\*\*$/);
    if (!head) continue;
    const title = head[2]!.trim();
    let url = "";
    let snippet = "";
    for (let i = 1; i < lines.length; i++) {
      const urlM = lines[i]!.match(/^URL:\s*(\S+)$/i);
      if (urlM) {
        url = urlM[1]!;
        continue;
      }
      if (!snippet) snippet = lines[i]!;
    }
    if (title && url) out.push({ title, url, snippet });
  }
  return out;
}

/** Plain-text excerpt from `# Fetched: url` web_fetch output. */
export function parseWebFetchExcerpt(output: string, maxChars = 480): string {
  const trimmed = output.trim();
  if (!trimmed) return "";
  let body = trimmed.replace(/^#\s+Fetched:\s*\S+\s*(?:\r?\n|$)/m, "").trim();
  if (!body && /^#\s+Fetched:/m.test(trimmed)) {
    body = trimmed.split(/\r?\n/).slice(1).join("\n").trim();
  }
  if (!body) body = trimmed;
  const single = body.replace(/\s+/g, " ").trim();
  return truncate(single, maxChars);
}

export function webSearchHits(line: StreamLineData): WebSearchHit[] {
  if (line.kind !== "tool-plain") return [];
  if (toolShortName(line.tool.toolName) !== "web_search") return [];
  if (line.tool.state !== "ok" || !line.tool.output) return [];
  return parseWebSearchOutput(line.tool.output);
}

export function webExploreDetail(line: StreamLineData, outputMax = 2400): WebExploreDetail | null {
  if (!isWebExploreLine(line)) return null;
  const args = parseArgs(line.tool.argumentsJson);
  const name = toolShortName(line.tool.toolName);
  const detail: WebExploreDetail = {};
  if (name === "web_search") {
    const q = (args && typeof args.query === "string" ? args.query : "") || line.detail || "";
    if (q.trim()) detail.query = q.trim();
  } else {
    const u = (args && typeof args.url === "string" ? args.url : "") || line.detail || "";
    if (u.trim()) detail.url = u.trim();
  }
  const out = line.tool.output?.trim();
  if (out && line.kind === "tool-plain") {
    if (name === "web_search") {
      const hits = parseWebSearchOutput(out);
      if (hits.length > 0) detail.searchHits = hits;
      else detail.rawOutput = truncate(out, outputMax);
    } else {
      const excerpt = parseWebFetchExcerpt(out, 480);
      if (excerpt) detail.fetchExcerpt = excerpt;
      else detail.rawOutput = truncate(out, outputMax);
    }
  }
  return detail;
}

/** Cursor-style fold header: “Explored 18 files · 22 searches”. */
/** Cursor-style `L430-509` from read_file offset/limit or `LINE|` output rows. */
export function readLineRange(tool: ToolItem): string | null {
  const args = parseArgs(tool.argumentsJson);
  let start = 1;
  let end: number | null = null;

  if (args) {
    if (typeof args.offset === "number" && args.offset > 0) start = args.offset;
    else if (typeof args.offset === "string") {
      const n = parseInt(args.offset, 10);
      if (!Number.isNaN(n) && n > 0) start = n;
    }
    let limit: number | null = null;
    if (typeof args.limit === "number" && args.limit > 0) limit = args.limit;
    else if (typeof args.limit === "string") {
      const n = parseInt(args.limit, 10);
      if (!Number.isNaN(n) && n > 0) limit = n;
    }
    if (limit !== null) end = start + limit - 1;
  }

  if (tool.output) {
    const rows = tool.output.split(/\r?\n/).filter((row) => /^\d+\|/.test(row.trim()));
    if (rows.length > 0) {
      const first = rows[0]!.match(/^(\d+)\|/);
      const last = rows[rows.length - 1]!.match(/^(\d+)\|/);
      if (first && last) {
        start = Number(first[1]);
        end = Number(last[1]);
      }
    }
  }

  if (end === null) return null;
  return start === end ? `L${start}` : `L${start}-${end}`;
}

function exploreReadLabel(
  tool: ToolItem,
  path: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
  live = false,
): string {
  const skillName = skillNameFromSkillMdPath(path);
  if (skillName) {
    return live ? t("stream.usingSkillLabel", { name: skillName }) : t("stream.usedSkillLabel", { name: skillName });
  }
  const name = basename(path);
  const range = readLineRange(tool);
  if (live) {
    return range ? t("stream.exploreReadingRange", { name, range }) : t("stream.exploreReading", { name });
  }
  return range ? t("stream.exploreReadRange", { name, range }) : t("stream.exploreRead", { name });
}

/** `{ start, end }` line numbers from a read_file range label (`L430-509`). */
export function readLineRangeBounds(tool: ToolItem): { start?: number; end?: number } {
  const range = readLineRange(tool);
  if (!range) return {};
  const m = range.match(/^L(\d+)(?:-(\d+))?$/);
  if (!m) return {};
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return { start, end };
}

/** Workspace path + optional line range when the user clicks an explore step. */
export function exploreStepOpenTarget(
  line: StreamLineData,
): { path: string; line?: number; endLine?: number } | null {
  const hits = exploreStepHits(line);
  if (hits.length > 0) {
    return { path: hits[0]!.path.replace(/\\/g, "/"), line: hits[0]!.line };
  }
  const listed = exploreStepPaths(line);
  if (listed.length > 0) {
    return { path: listed[0]!.replace(/\\/g, "/") };
  }
  const path = exploreStepOpenPathFromArgs(line);
  if (!path) return null;
  if (line.kind === "tool-running" || line.kind === "tool-plain") {
    if (toolCategory(line.tool.toolName) === "read") {
      const bounds = readLineRangeBounds(line.tool);
      return { path, line: bounds.start, endLine: bounds.end };
    }
  }
  return { path };
}

/** Workspace path a explore step should open when clicked (args / line metadata only). */
function exploreStepOpenPathFromArgs(line: StreamLineData): string | null {
  if (line.kind === "tool-write") return line.path.replace(/\\/g, "/");
  if (line.path) return line.path.replace(/\\/g, "/");
  if (line.kind === "tool-running" || line.kind === "tool-plain" || line.kind === "tool-cmd") {
    const fromTool = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
    if (fromTool) return fromTool.replace(/\\/g, "/");
    const args = parseArgs(line.tool.argumentsJson);
    if (args && typeof args.path === "string") return args.path.replace(/\\/g, "/");
  }
  return null;
}

/** Workspace path a explore step should open when clicked. */
export function exploreStepOpenPath(line: StreamLineData): string | null {
  return exploreStepOpenTarget(line)?.path ?? null;
}

/** Resolve workspace path for explore rows (args, line metadata, then stream line path). */
function resolveExploreOpenPath(line: StreamLineData): string | undefined {
  const fromTarget = exploreStepOpenPath(line);
  if (fromTarget) return fromTarget;
  if (line.path) return line.path.replace(/\\/g, "/");
  if (line.kind === "tool-running" || line.kind === "tool-plain" || line.kind === "tool-cmd") {
    const fromTool = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
    if (fromTool) return fromTool.replace(/\\/g, "/");
    const args = parseArgs(line.tool.argumentsJson);
    if (args && typeof args.path === "string" && args.path.trim() !== "") {
      return args.path.replace(/\\/g, "/");
    }
  }
  return undefined;
}

/** Grep/glob explore row — verb + scope/pattern tail; file pill only when there is no hit/path list. */
function grepGlobStepView(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
  live: boolean,
): ExploreStepView {
  if (line.kind !== "tool-running" && line.kind !== "tool-plain") {
    return { verb: line.label, live };
  }
  const tool = line.tool;
  const isGlob = toolShortName(tool.toolName) === "glob";
  const args = parseArgs(tool.argumentsJson);
  const raw =
    (args && typeof args.pattern === "string" ? args.pattern : "") ||
    (args && typeof args.glob === "string" ? args.glob : "") ||
    line.detail ||
    "";
  const pattern = truncate(displaySearchPattern(raw), 48);
  const scopeRaw = args && typeof args.path === "string" ? args.path : "";
  const scope = scopeRaw ? displaySearchPattern(scopeRaw) || scopeRaw : "";

  const verb = live
    ? t(isGlob ? "stream.exploreGlobbingVerb" : "stream.exploreGreppingVerb")
    : t(isGlob ? "stream.exploreGlobVerb" : "stream.exploreGreppedVerb");

  const tail = scope
    ? isGlob
      ? t("stream.exploreGlobScopeTail", { pattern, scope })
      : t("stream.exploreGrepScopeTail", { pattern, scope })
    : t(isGlob ? "stream.exploreGlobPatternTail" : "stream.exploreGrepPatternTail", { pattern });

  const hits = exploreStepHits(line);
  const globPaths = exploreStepPaths(line);
  if (hits.length > 0 || globPaths.length > 0) {
    return { verb, tail, live };
  }

  const click = grepClickTarget(line, tail.replace(/`/g, ""));
  if (click.fileName) {
    return {
      verb,
      openPath: click.openPath,
      fileName: click.fileName,
      tail: click.tail,
      live,
    };
  }
  return { verb, tail, live };
}

/** Web search / fetch explore row — verb + query or URL tail (Cursor-style). */
function webToolStepView(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
  live: boolean,
): ExploreStepView {
  if (line.kind !== "tool-running" && line.kind !== "tool-plain") {
    return { verb: line.label, live };
  }
  const name = toolShortName(line.tool.toolName);

  const verb = live
    ? name === "web_search"
      ? t("stream.exploreWebSearchingTitle")
      : t("stream.exploreWebFetchingTitle")
    : name === "web_search"
      ? t("stream.exploreWebSearchedTitle")
      : t("stream.exploreWebFetchedTitle");
  const detail = webExploreDetail(line);
  const tailRaw =
    name === "web_search"
      ? detail?.query ?? line.detail ?? ""
      : detail?.url ?? line.detail ?? "";
  const tail = tailRaw.trim() ? truncate(tailRaw.trim(), 96) : undefined;
  return { verb, tail, live };
}

/** Cursor timeline row: verb + optional clickable file + muted tail. */
export function exploreStepView(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
  opts?: { priorTools?: readonly ToolItem[] },
): ExploreStepView {
  const live = line.kind === "tool-running";
  const openPath = resolveExploreOpenPath(line);

  if (line.kind === "tool-running" || line.kind === "tool-plain") {
    const tool = line.tool;
    const cat = toolCategory(tool.toolName);
    if (cat === "read") {
      if (toolShortName(tool.toolName) === "read_tool_artifact") {
        const artifactPath =
          openPath && isToolResultsArtifactPath(openPath) ? openPath : undefined;
        const fields = sideResultHarnessFields(tool, opts?.priorTools, t);
        return {
          verb: live ? t("stream.sideResultReadingVerb") : t("stream.sideResultReadVerb"),
          openPath: artifactPath,
          fileName: fields.name,
          tail: fields.meta,
          live,
        };
      }
    }
    if (cat === "read" && openPath) {
      const skillName = skillExploreName(openPath);
      if (skillName) {
        const label = live
          ? t("stream.usingSkillLabel", { name: skillName })
          : t("stream.usedSkillLabel", { name: skillName });
        return { verb: label, openPath, live };
      }
      return {
        verb: live ? t("stream.exploreReadingVerb") : t("stream.exploreReadVerb"),
        openPath,
        fileName: basename(openPath),
        tail: readLineRange(tool) ?? undefined,
        live,
      };
    }
    if (cat === "search" || cat === "mcp") {
      const name = toolShortName(tool.toolName);
      if (name === "grep" || name === "glob") {
        return grepGlobStepView(line, t, live);
      }
      if (name === "web_search" || name === "web_fetch") {
        return webToolStepView(line, t, live);
      }
      const label = exploreStepLabel(line, t);
      const { rest } = splitLabelVerb(label);
      const click = grepClickTarget(line, rest);
      const ticked = label.match(/^(.+?)`([^`]+)`(.*)$/);
      if (ticked) {
        const tailSuffix = ticked[3]?.trim();
        return {
          verb: ticked[1]!.trim(),
          openPath: click.openPath,
          fileName: click.fileName ?? ticked[2],
          tail: click.tail ?? (tailSuffix || undefined),
          live,
        };
      }
      const { verb } = splitLabelVerb(label);
      return { verb, ...click, live };
    }
  }

  const label = exploreStepLabel(line, t);
  const { verb, rest } = splitLabelVerb(label);
  return {
    verb,
    openPath: openPath ?? undefined,
    fileName: openPath ? basename(openPath) : undefined,
    tail: rest || undefined,
    live,
  };
}

export function exploreGroupTitle(opts: {
  readCount: number;
  searchCount: number;
  pathCount: number;
  stepCount: number;
  hasWrite: boolean;
  hasRead: boolean;
  t: (key: string) => string;
  tn: (key: string, n: number) => string;
}): string {
  const { readCount, searchCount, pathCount, stepCount, hasWrite, hasRead, t, tn } = opts;
  if (hasWrite && !hasRead) return tn("stream.editedFiles", pathCount || 1);
  const bits: string[] = [];
  if (readCount > 0) bits.push(tn("stream.exploreFilesOnly", readCount));
  if (searchCount > 0) bits.push(tn("stream.exploreSearchesOnly", searchCount));
  if (bits.length === 0) return tn("stream.exploredTools", Math.max(1, stepCount));
  return `${t("stream.exploredPrefix")} ${bits.join(" · ")}`;
}

export function exploreStepLabel(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (line.kind === "tool-running") {
    const tool = line.tool;
    const cat = toolCategory(tool.toolName);
    const readPath = line.path ?? exploreStepOpenPath(line);
    if (cat === "read" && readPath) return exploreReadLabel(tool, readPath, t, true);
    if (cat === "search" || cat === "mcp") {
      const name = toolShortName(tool.toolName);
      const args = parseArgs(tool.argumentsJson);
      if (name === "grep" || name === "glob") {
        const raw =
          (args && typeof args.pattern === "string" ? args.pattern : "") ||
          (args && typeof args.glob === "string" ? args.glob : "") ||
          line.detail ||
          "";
        const pattern = truncate(displaySearchPattern(raw), 48);
        const scope = args && typeof args.path === "string" ? args.path : "";
        return scope
          ? name === "glob"
            ? t("stream.exploreSearchingGlobIn", { pattern, scope: displaySearchPattern(scope) || scope })
            : t("stream.exploreGreppingIn", { pattern, scope: displaySearchPattern(scope) || scope })
          : name === "glob"
            ? t("stream.exploreSearchingGlob", { pattern })
            : t("stream.exploreGrepping", { pattern });
      }
      if (name === "web_search") {
        return t("stream.exploreWebSearchingTitle");
      }
      if (name === "web_fetch") {
        return t("stream.exploreWebFetchingTitle");
      }
      if (cat === "mcp") {
        const row = exploreStepKindRow(line, t);
        if (row) return exploreStepKindPlain(row);
      }
    }
    const kindRow = exploreStepKindRow(line, t);
    if (kindRow) return exploreStepKindPlain(kindRow);
    return line.label;
  }
  if (line.kind !== "tool-plain") return line.label;
  const tool = line.tool;
  const name = toolShortName(tool.toolName);
  const args = parseArgs(tool.argumentsJson);

  if (name === "grep" || name === "glob") {
    const raw =
      (args && typeof args.pattern === "string" ? args.pattern : "") ||
      (args && typeof args.glob === "string" ? args.glob : "") ||
      line.detail ||
      "";
    const pattern = truncate(displaySearchPattern(raw), 48);
    const scope = args && typeof args.path === "string" ? args.path : "";
    return scope
      ? name === "glob"
        ? t("stream.exploreSearchedGlobIn", { pattern, scope: displaySearchPattern(scope) || scope })
        : t("stream.exploreGreppedIn", { pattern, scope: displaySearchPattern(scope) || scope })
      : name === "glob"
        ? t("stream.exploreSearchedGlob", { pattern })
        : t("stream.exploreGrepped", { pattern });
  }
  if (name === "web_search") {
    return t("stream.exploreWebSearchedTitle");
  }
  if (name === "web_fetch") {
    return t("stream.exploreWebFetchedTitle");
  }
  const readPath = line.path ?? exploreStepOpenPath(line);
  if (toolCategory(tool.toolName) === "read" && readPath) {
    return exploreReadLabel(tool, readPath, t);
  }
  if (toolCategory(tool.toolName) === "mcp") {
    const row = exploreStepKindRow(line, t);
    if (row) return exploreStepKindPlain(row);
  }
  const kindRow = exploreStepKindRow(line, t);
  if (kindRow) return exploreStepKindPlain(kindRow);
  return line.label + (line.detail ? ` · ${line.detail}` : "");
}

/** MCP call arguments JSON for explore timeline (pretty-printed). */
export function mcpExploreArgs(line: StreamLineData): string | null {
  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return null;
  if (toolCategory(line.tool.toolName) !== "mcp") return null;
  const raw = line.tool.argumentsJson?.trim();
  if (!raw || raw === "{}") return null;
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, 2);
  } catch {
    return raw;
  }
}

export function mcpExploreArgCount(argumentsJson: string | undefined): number {
  const v = parseArgs(argumentsJson ?? "");
  return v ? Object.keys(v).length : 0;
}

/** Pretty-print MCP JSON payloads for harness raw folds. */
export function prettyMcpJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, 2);
  } catch {
    return raw;
  }
}

export function exploreStepHits(line: StreamLineData): GrepHit[] {
  if (line.kind !== "tool-plain") return [];
  if (line.tool.state !== "ok" || !line.tool.output) return [];
  const name = toolShortName(line.tool.toolName);
  if (name === "grep") return parseGrepOutput(line.tool.output);
  return [];
}

export function exploreStepPaths(line: StreamLineData): string[] {
  if (line.kind !== "tool-plain") return [];
  if (line.tool.state !== "ok" || !line.tool.output) return [];
  const name = toolShortName(line.tool.toolName);
  if (name === "glob") {
    return parsePathListOutput(line.tool.output);
  }
  return [];
}

/** MCP tool JSON/text output for explore timeline (truncated for UI). */
export function mcpExploreOutput(line: StreamLineData, maxLen = 12_000): string | null {
  if (line.kind !== "tool-plain") return null;
  const out = line.tool.output?.trim();
  if (line.tool.state !== "ok" || !out) return null;
  if (out.length <= maxLen) return out;
  return `${out.slice(0, maxLen)}\n…`;
}

export interface McpResultEntityRow {
  primary: string;
  secondary?: string;
}

/** Structured preview for MCP harness detail (entity lists, success flag). */
export interface McpResultPreview {
  ok: boolean;
  entityType?: string;
  count: number;
  total?: number;
  rows: McpResultEntityRow[];
  hasMore: boolean;
}

function entityRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function entityDisplayName(row: Record<string, unknown>): string {
  for (const key of ["name", "Name", "displayName", "DisplayName", "logicalName", "LogicalName"]) {
    const val = row[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  for (const key of ["id", "Id", "objectId", "ObjectId"]) {
    const val = row[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "—";
}

function extractMcpEntities(root: unknown): {
  ok: boolean;
  entityType?: string;
  entities: Record<string, unknown>[];
  total?: number;
} | null {
  const obj = entityRecord(root);
  if (!obj) return null;
  const ok = obj.success !== false;
  const result = entityRecord(obj.result) ?? obj.data ?? entityRecord(obj.Data);
  if (!result) {
    if (Array.isArray(obj.Entities)) {
      return { ok, entities: obj.Entities.map((e) => entityRecord(e)).filter(Boolean) as Record<string, unknown>[] };
    }
    return { ok, entities: [] };
  }
  const data: Record<string, unknown> = entityRecord(result.Data) ?? result;
  const entitiesRaw = data.Entities ?? result.Entities;
  const entities = Array.isArray(entitiesRaw)
    ? (entitiesRaw.map((e) => entityRecord(e)).filter(Boolean) as Record<string, unknown>[])
    : [];
  const total =
    typeof data.TotalRecordCount === "number"
      ? data.TotalRecordCount
      : typeof result.TotalRecordCount === "number"
        ? result.TotalRecordCount
        : undefined;
  const entityType =
    typeof result.logicalName === "string"
      ? result.logicalName
      : typeof data.logicalName === "string"
        ? data.logicalName
        : entities[0] && typeof entities[0].logicalName === "string"
          ? String(entities[0].logicalName)
          : undefined;
  return {
    ok,
    entityType,
    entities,
    total,
  };
}

export function parseMcpResultPreview(output: string, rowLimit = 6): McpResultPreview | null {
  try {
    const parsed = JSON.parse(output) as unknown;
    const pack = extractMcpEntities(parsed);
    if (!pack) return null;
    const slice = pack.entities.slice(0, rowLimit);
    const rows: McpResultEntityRow[] = slice.map((row) => {
      const primary = entityDisplayName(row);
      const logical =
        typeof row.logicalName === "string" && row.logicalName.trim() ? row.logicalName.trim() : undefined;
      const secondary =
        logical && logical !== primary
          ? logical
          : typeof row.objectId === "string" && row.objectId !== primary
            ? row.objectId
            : undefined;
      return { primary, secondary };
    });
    return {
      ok: pack.ok,
      entityType: pack.entityType,
      count: pack.entities.length,
      total: pack.total,
      rows,
      hasMore: pack.entities.length > rowLimit,
    };
  } catch {
    return null;
  }
}

/** One-line hint from common MCP CRM/entity JSON envelopes. */
export function mcpExploreResultHint(output: string): string | null {
  const preview = parseMcpResultPreview(output, 999);
  if (!preview || preview.count === 0) return null;
  if (typeof preview.total === "number" && preview.total > preview.count) {
    return `${preview.count} / ${preview.total}`;
  }
  return String(preview.count);
}

/**
 * Split an explore label into its leading verb and the rest so the timeline can
 * mute arguments the way Cursor does. Backticks around interpolated values are
 * display-only and are dropped here.
 */
export function splitLabelVerb(label: string): { verb: string; rest: string } {
  const plain = label.replace(/`/g, "");
  const space = plain.indexOf(" ");
  if (space <= 0) return { verb: plain, rest: "" };
  return { verb: plain.slice(0, space), rest: plain.slice(space + 1) };
}

/** Cursor explore row text: verb + fileName + optional tail (no duplicated path). */
export function formatExploreStepDisplay(view: ExploreStepView): string {
  const parts: string[] = [view.verb];
  if (view.fileName) {
    parts.push(view.fileName);
    if (view.tail && view.tail !== view.fileName) parts.push(view.tail);
  } else if (view.tail) {
    parts.push(view.tail);
  }
  return parts.join(" ");
}

export function shellCommand(tool: ToolItem): string {
  const args = parseArgs(tool.argumentsJson);
  if (args && typeof args.command === "string") return args.command;
  return tool.argumentsJson;
}

/**
 * Optional human-readable one-liner for a shell call (`args.description`, schema-added 2026-10).
 * Rendered as the activity-row tail ("what this step does"); undefined → row renders exactly
 * as before, so absence degrades silently.
 */
export function shellWhy(tool: ToolItem): string | undefined {
  const args = parseArgs(tool.argumentsJson);
  const why = args && typeof args.description === "string" ? args.description.trim() : "";
  return why ? why : undefined;
}

/**
 * Header-friendly single line for a shell command.
 *
 * The card header is one line tall and CSS-collapses newlines into spaces, so a multi-line
 * script would render as one unreadable run of text. Show its first line plus how many
 * lines follow; callers keep the full script in `title`.
 */
export function inlineShellCommand(command: string, moreLabel: (n: number) => string): string {
  const lines = command
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length <= 1) return command.trim();
  return `${lines[0]} ${moreLabel(lines.length - 1)}`;
}

/**
 * Cursor shell header badge: primary cmdlet/binary plus line count when multi-line.
 * Example: `Get-ChildItem, 6+`
 */
export function shellToolBadge(command: string): string {
  const lines = command
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  let tool = "shell";
  for (const line of lines) {
    const candidate = shellPrimaryTool(line);
    if (candidate !== "shell") {
      tool = candidate;
      break;
    }
  }
  if (tool === "shell" && lines[0]) tool = shellPrimaryTool(lines[0]);
  if (lines.length > 1) return `${tool}, ${lines.length}+`;
  return tool;
}

/** First cmdlet / binary token from a one-line shell command. */
export function shellPrimaryTool(line: string): string {
  const psCmdlet = line.match(/\b([A-Z][a-z]+-[A-Z][a-zA-Z]+)\b/);
  if (psCmdlet) return psCmdlet[1]!;
  if (/^\s*\$\w+\s*=/.test(line)) return "shell";
  const stripped = line.replace(/^\s*\$\w+\s*=\s*/, "").trim();
  const token = stripped.match(/^(['"]?)([^\s|;&><]+)\1/);
  if (token?.[2]) return token[2].replace(/^['"]|['"]$/g, "");
  return "shell";
}

/** Model-supplied one-liner for the shell card header; empty when not provided. */
export function shellDescription(tool: ToolItem): string {
  const args = parseArgs(tool.argumentsJson);
  if (args && typeof args.description === "string") return args.description.trim();
  return "";
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Timeline display: show basename when the pattern is a path (Cursor-style). */
function displaySearchPattern(raw: string): string {
  if (!raw) return raw;
  if (raw.includes("/") || raw.includes("\\")) {
    return basename(raw.replace(/\\/g, "/"));
  }
  return raw;
}

function pathLooksLikeFile(p: string): boolean {
  if (/[*?[\]{}]/.test(p)) return false;
  const base = basename(p.replace(/\\/g, "/"));
  return /\.[a-zA-Z0-9]+$/.test(base);
}

function restWithoutFileSuffix(rest: string, fileName: string): string | undefined {
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let trimmed = rest
    .replace(new RegExp(`\\s+(?:in|·)\\s+${escaped}$`, "i"), "")
    .replace(new RegExp(`^${escaped}\\s+`, "i"), "")
    .replace(new RegExp(`^在\\s+${escaped}\\s+中(?:搜索\\s+)?`, "i"), "")
    .replace(new RegExp(`^${escaped}\\s+中(?:搜索\\s+)?`, "i"), "")
    .trim();
  return trimmed || undefined;
}

/** Grep/glob row: link the file when scope or first hit is a file path. */
function grepClickTarget(
  line: StreamLineData,
  rest: string,
): Pick<ExploreStepView, "openPath" | "fileName" | "tail"> {
  const hits = exploreStepHits(line);
  if (hits.length > 0) {
    const p = hits[0]!.path;
    const name = basename(p);
    return { openPath: p, fileName: name, tail: restWithoutFileSuffix(rest, name) };
  }
  const globPaths = exploreStepPaths(line);
  if (globPaths.length > 0) {
    const p = globPaths[0]!;
    const name = basename(p);
    return { openPath: p.replace(/\\/g, "/"), fileName: name };
  }
  if (line.kind !== "tool-running" && line.kind !== "tool-plain") {
    return { tail: rest || undefined };
  }
  const args = parseArgs(line.tool.argumentsJson);
  const scope = typeof args?.path === "string" ? args.path : "";
  if (scope && pathLooksLikeFile(scope)) {
    const name = basename(scope);
    return {
      openPath: scope.replace(/\\/g, "/"),
      fileName: name,
      tail: restWithoutFileSuffix(rest, name),
    };
  }
  if (toolShortName(line.tool.toolName) === "glob") {
    const raw =
      (typeof args?.pattern === "string" ? args.pattern : "") ||
      (typeof args?.glob === "string" ? args.glob : "") ||
      "";
    if (raw && pathLooksLikeFile(raw)) {
      const name = basename(raw.replace(/\\/g, "/"));
      return {
        openPath: raw.replace(/\\/g, "/"),
        fileName: name,
      };
    }
  }
  return { tail: rest || undefined };
}
// aaa
// 1111
