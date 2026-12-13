/** Harness activity row: fixed kind colors (B) + Icon.tsx mapping. */

import {
  isToolResultsArtifactPath,
  summarizeArgs,
  toolCategory,
  toolDisplayLabel,
  toolShortName,
  toolTargetPath,
  truncate,
} from "@laji/client-core/shared/args";
import type { ToolItem } from "@laji/client-core/shared/model";

import type { StreamLineData } from "./activity-stream-group";
import type { IconName } from "./components/Icon";
import {
  exploreReadPathForLine,
  exploreStepKindRow,
  exploreStepOpenTarget,
  isGatePullTool,
  shellCommand,
  shellWhy,
  skillNameFromSkillMdPath,
  webExploreDetail,
  type ExploreStepKindRow,
} from "./stream-tool-labels";
import { gatePullRowFields } from "./gate-pull-display";
import { sideResultHarnessFields } from "./side-result-display";
import type { HarnessStreamLinkLead } from "./harness-stream-link";

type StreamTranslate = Parameters<typeof exploreStepKindRow>[1];

export type HarnessStreamCat =
  | "think"
  | "note"
  | "skill"
  | "mcp"
  | "read"
  | "search"
  | "shell"
  | "write"
  | "tool"
  | "explore"
  | "subagents"
  | "plan"
  | "mode"
  | "questions"
  | "todos"
  | "next"
  | "wait"
  /** 上下文压缩行（此前为手搓 DOM，游离在枚举外）。 */
  | "compact"
  /** Continue Working — Pause 尾行。 */
  | "pause"
  /** 文件变更汇总行（StreamRunChanges 折叠头）。 */
  | "files"
  /** 产物清单行（RunArtifactsBlock 折叠头）。 */
  | "artifacts"
  /** 记忆写入行（remember / forget / correct / digest / extract）。 */
  | "memory";

export type SubagentHarnessKindTag = "explore" | "general";

export interface HarnessStreamModel {
  cat: HarnessStreamCat;
  tagLabel: string;
  /** Override default cat icon (e.g. todo-started uses `todoLine` while cat stays `todos`). */
  icon?: IconName;
  verb?: string;
  name: string;
  meta?: string;
  /** Tooltip / popover body (e.g. localized policy deny reason). */
  metaTitle?: string;
  /** 策略拒绝 / Stop 截断等：meta 可点，弹出 `metaTitle` 说明（用户审批拒无 title、不可点）。 */
  metaReasonClickable?: boolean;
  /** 审批 meta 着色：pending / allowed（绿）/ denied（红）；cancelled = Stop 截断工具。 */
  metaTone?: "pending" | "allowed" | "denied" | "cancelled";
  path?: string;
  /** Shimmer / row pulse (includes explore `trailLive` between tool batches). */
  live: boolean;
  /** True only while the tool row is `tool-running` — drives the spinner icon. */
  executing?: boolean;
  /** Write harness head: diff line stats (shown once on summary row). */
  statAdded?: number;
  statRemoved?: number;
  /** Think / Explore live: tail line in `.harness-stream-preview` (omit when settled). */
  summaryPreview?: string;
  /** Shell 行尾人话描述（args.description，可省）：name 之后、meta 之前，缺失整段不渲染。 */
  why?: string;
  /** Micro-logo before clickable name/path (only subagent wait + Side read_tool_artifact). */
  linkLead?: HarnessStreamLinkLead;
}

export const HARNESS_STREAM_ICON: Record<HarnessStreamCat, IconName> = {
  think: "sparkles",
  note: "message",
  skill: "skill",
  mcp: "plug",
  read: "file",
  search: "search",
  shell: "terminal",
  write: "pencil",
  tool: "search",
  explore: "scanSearch",
  subagents: "subagents",
  plan: "listChecks",
  mode: "settings",
  questions: "message",
  todos: "todoCheck",
  next: "arrowRight",
  wait: "clock",
  /** 与 think 同族：都是「模型侧事件」行。 */
  compact: "compress",
  pause: "pause",
  files: "file",
  artifacts: "box",
  memory: "thought",
};

function tagLabelFor(cat: HarnessStreamCat): string {
  if (cat === "mcp") return "MCP";
  if (cat === "skill") return "Skill";
  if (cat === "shell") return "Shell";
  if (cat === "think") return "Think";
  if (cat === "note") return "Note";
  if (cat === "explore") return "Explore";
  if (cat === "subagents") return "Subagents";
  if (cat === "write") return "Write";
  if (cat === "plan") return "Plan";
  if (cat === "mode") return "Mode";
  if (cat === "questions") return "Questions";
  if (cat === "todos") return "Todos";
  if (cat === "next") return "Next";
  if (cat === "wait") return "等待";
  if (cat === "compact") return "Compact";
  if (cat === "pause") return "Pause";
  if (cat === "files") return "Files";
  if (cat === "artifacts") return "产物";
  if (cat === "memory") return "Memory";
  return "Tool";
}

/** 分类的英文短标（Write / Read / Shell …），折叠条占位头要用。 */
export function harnessCatLabel(cat: HarnessStreamCat): string {
  return tagLabelFor(cat);
}

/** Memory 行动作词：action → verb（写入记忆 / 删除记忆 / 编辑记忆 / 会话摘要 / 提取偏好）。 */
export function memoryActionVerb(action: string): string {
  if (action === "forget") return "删除记忆";
  if (action === "correct") return "编辑记忆";
  if (action === "digest") return "会话摘要";
  if (action === "extract") return "提取偏好";
  return "写入记忆";
}

/** Memory 行结果 meta 文案（appended 不出 meta，name 即内容）。 */
export function memoryOutcomeMeta(outcome: string, reason: string): {
  meta?: string;
  metaTone?: "denied";
} {
  if (outcome === "duplicate") return { meta: "已在记忆中" };
  if (outcome === "revoked") return { meta: "已移除" };
  if (outcome === "rejected" || outcome === "conflict") {
    return { meta: reason ? `推断未经确认，已拒收` : "写入被拒", metaTone: "denied" };
  }
  return {};
}

/** 产物清单折叠头：`Artifacts · 产物 · 3 个文件`（不接 statAdded / statRemoved —— 它不是差异）。 */
export function buildArtifactsHarnessModel(opts: {
  tagLabel: string;
  name: string;
  meta?: string;
}): HarnessStreamModel {
  return {
    cat: "artifacts",
    tagLabel: opts.tagLabel,
    name: opts.name,
    meta: opts.meta,
    live: false,
  };
}

/** Memory 行 harness 模型（恒终态；live 阶段由 remember 工具自身 ToolCallStarted 覆盖）。 */
export function buildMemoryHarnessModel(line: {
  action: string;
  outcome: string;
  note: string;
  entryId: string;
  reason: string;
}): HarnessStreamModel {
  return {
    cat: "memory",
    tagLabel: tagLabelFor("memory"),
    verb: memoryActionVerb(line.action),
    name: line.note,
    ...memoryOutcomeMeta(line.outcome, line.reason),
    live: false,
  };
}

/** 上下文压缩行 — tag「Compact」+ 「上下文压缩」，右侧 −n% 胶囊由调用方作为 trailing 传入。 */
export function buildCompactHarnessModel(name: string): HarnessStreamModel {
  return {
    cat: "compact",
    tagLabel: tagLabelFor("compact"),
    name,
    live: false,
  };
}

/** Continue Working 尾行 — tag / 标题由调用方给（budget / cancelled / stream 三种原因）。 */
export function buildPauseHarnessModel(opts: {
  tagLabel: string;
  name: string;
  /** 中断原因的短标签，与 name 同行（不折进下方的追加指示框）。 */
  meta?: string;
  live?: boolean;
  failed?: boolean;
  /** 覆盖默认的 pause 图标（用户主动停止的轮次用 `stop`，不是暂停）。 */
  icon?: IconName;
}): HarnessStreamModel {
  return {
    cat: "pause",
    tagLabel: opts.tagLabel,
    name: opts.name,
    meta: opts.meta,
    live: opts.live ?? false,
    ...(opts.icon ? { icon: opts.icon } : {}),
  };
}

/** 文件变更折叠头 — 名 + 计数 chip + ±行数（meta / stat 走 HarnessStreamRow 既有槽位）。 */
export function buildFilesHarnessModel(opts: {
  tagLabel: string;
  name: string;
  meta?: string;
  statAdded?: number;
  statRemoved?: number;
}): HarnessStreamModel {
  return {
    cat: "files",
    tagLabel: opts.tagLabel,
    name: opts.name,
    meta: opts.meta,
    statAdded: opts.statAdded,
    statRemoved: opts.statRemoved,
    live: false,
  };
}

/** Subagents accordion group head — count in `name` (e.g. i18n section count without leading dot). */
export function buildSubagentsGroupHarnessModel(opts: { countLabel: string; live: boolean }): HarnessStreamModel {
  return {
    cat: "subagents",
    tagLabel: tagLabelFor("subagents"),
    name: opts.countLabel,
    live: opts.live,
  };
}

export function subagentHarnessKindTag(subagentKind: string): {
  tag: SubagentHarnessKindTag;
  tagLabel: string;
} {
  const k = subagentKind.trim().toLowerCase();
  if (k === "explore") return { tag: "explore", tagLabel: "Explore" };
  if (k === "general") return { tag: "general", tagLabel: "General" };
  if (k) return { tag: "general", tagLabel: k };
  return { tag: "general", tagLabel: "General" };
}

/** FileExploreGroup summary — batched read/grep steps (harness group head only). */
/**
 * Shell harness summary row: the row's primary text is the model's `args.description` when
 * present (`description`), else the command. The command is not repeated in the row — the
 * expanded body renders it in full (`$ command` in `ShellRunHarnessBody`).
 */
export function buildShellHarnessHeadModel(
  command: string,
  opts: { live: boolean; meta?: string; metaTone?: HarnessStreamModel["metaTone"]; description?: string },
): HarnessStreamModel {
  const description = opts.description?.trim() ?? "";
  return {
    cat: "shell",
    tagLabel: tagLabelFor("shell"),
    name: description !== "" ? description : command,
    meta: opts.meta,
    metaTone: opts.metaTone,
    live: opts.live,
    executing: opts.live,
  };
}

export function buildExploreGroupHarnessModel(opts: {
  title: string;
  pathHint?: string;
  live: boolean;
  /** Spinner on group head between tool batches (trailing explore). */
  executing?: boolean;
  liveStatusLabel?: string;
  summaryPreview?: string;
}): HarnessStreamModel {
  return {
    cat: "explore",
    tagLabel: tagLabelFor("explore"),
    name: opts.live && opts.liveStatusLabel ? opts.liveStatusLabel : opts.title,
    meta: opts.pathHint,
    summaryPreview: opts.summaryPreview,
    live: opts.live,
    executing: opts.executing ?? false,
  };
}

function harnessFieldsFromKindRow(
  line: StreamLineData & { tool: ToolItem },
  kindRow: ExploreStepKindRow,
  t: StreamTranslate,
): Pick<HarnessStreamModel, "verb" | "name" | "meta"> {
  const cat = toolCategory(line.tool.toolName);
  if (kindRow.kind === "mcp" || kindRow.kind === "skill") {
    return { name: kindRow.name || kindRow.verb, meta: kindRow.meta };
  }
  if (cat === "search" || cat === "other") {
    const short = toolShortName(line.tool.toolName);
    // 取回工具（read_cleared_result）：入参里只有 call_id、「取回了多少字符」只在返回体里。
    // 通用兜底分支会丢掉 i18n 显示名、verb 回落成裸短名，所以这里改走 `gate-pull-display.ts`
    // —— 专用行 `GatePullHarnessRow` 用的是同一个函数，避免两处口径。
    if (isGatePullTool(line.tool.toolName)) {
      return gatePullRowFields(line.tool, t);
    }
    if (short === "web_search" || short === "web_fetch") {
      const running = line.kind === "tool-running";
      const detail = webExploreDetail(line);
      const argLine = summarizeArgs(line.tool.toolName, line.tool.argumentsJson);
      const lineDetail = "detail" in line ? line.detail : undefined;
      const primaryRaw =
        short === "web_search"
          ? detail?.query ?? kindRow.meta ?? argLine ?? lineDetail ?? ""
          : detail?.url ?? kindRow.meta ?? argLine ?? lineDetail ?? "";
      const primary = String(primaryRaw).trim();
      const verb =
        short === "web_search"
          ? running
            ? t("stream.exploreWebVerbSearching")
            : t("stream.exploreWebVerbSearch")
          : running
            ? t("stream.exploreWebVerbFetching")
            : t("stream.exploreWebVerbFetch");
      const name = primary || (running ? t("stream.exploreWebTargetPending") : short);
      return {
        verb,
        name: truncate(name, 120),
      };
    }
    if (short === "grep" || short === "glob") {
      return {
        verb: kindRow.verb,
        name: truncate(kindRow.meta ?? kindRow.name, 120),
      };
    }
    return {
      verb: toolDisplayLabel(line.tool.toolName, t),
      name: truncate(kindRow.meta ?? summarizeArgs(line.tool.toolName, line.tool.argumentsJson) ?? kindRow.name, 120),
    };
  }
  return { verb: kindRow.verb, name: kindRow.name, meta: kindRow.meta };
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function pathFromLine(line: StreamLineData): string | undefined {
  if ("path" in line && line.path) return line.path.replace(/\\/g, "/");
  const target = exploreStepOpenTarget(line);
  return target?.path;
}

function catFromKindRow(
  line: StreamLineData & { tool: ToolItem },
  kind: "mcp" | "skill" | "tool",
): HarnessStreamCat {
  if (kind === "mcp") return "mcp";
  if (kind === "skill") return "skill";
  const cat = toolCategory(line.tool.toolName);
  if (cat === "search") return "search";
  if (cat === "read") return "read";
  if (cat === "write") return "write";
  if (cat === "shell") return "shell";
  return "tool";
}

/** Build harness head model for tool timeline rows (B scheme). */
export function buildHarnessStreamModel(
  line: StreamLineData,
  t: StreamTranslate,
  opts?: { trailLive?: boolean; priorTools?: readonly ToolItem[] },
): HarnessStreamModel | null {
  if (line.kind === "tool-wait" || line.kind === "tool-cmd") {
    const cmd = shellCommand(line.tool) || line.detail || toolDisplayLabel(line.tool.toolName, t);
    return buildShellHarnessHeadModel(cmd, {
      live: line.kind === "tool-wait",
      description: shellWhy(line.tool),
    });
  }

  if (line.kind === "tool-write") {
    const preparing = line.running && line.tool.argsStreaming === true;
    const executing = line.running && !line.failed && !preparing;
    return {
      cat: "write",
      tagLabel: tagLabelFor("write"),
      // While the arguments are still streaming there is no path and nothing has been written yet.
      // The body already shows the paper + pencil, so the summary says nothing extra here — a
      //「准备写入」verb only repeats what the animation is already saying.
      verb: preparing
        ? ""
        : executing
          ? t("stream.editing")
          : t("stream.editFile"),
      name: basename(line.path),
      path: line.path || undefined,
      live: line.running && !line.failed,
      executing,
    };
  }

  if (line.kind !== "tool-plain" && line.kind !== "tool-running") return null;

  const executing = line.kind === "tool-running";
  const live = executing || Boolean(opts?.trailLive);
  const kindRow = exploreStepKindRow(line, t, { priorTools: opts?.priorTools });
  if (kindRow) {
    const cat = catFromKindRow(line, kindRow.kind);
    const short = toolShortName(line.tool.toolName);
    const artifactPath = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
    const sideArtifact =
      short === "read_tool_artifact" && isToolResultsArtifactPath(artifactPath) ? artifactPath : undefined;
    const openPath = sideArtifact
      ? sideArtifact
      : cat === "read"
        ? pathFromLine(line) ?? artifactPath
        : pathFromLine(line);
    const tagCat: HarnessStreamCat =
      cat === "mcp" || cat === "skill" || cat === "shell" ? cat : "tool";
    const fields = harnessFieldsFromKindRow(line, kindRow, t);
    return {
      cat,
      tagLabel: tagLabelFor(tagCat),
      ...fields,
      path: sideArtifact ?? (isToolResultsArtifactPath(openPath) ? undefined : openPath),
      linkLead: sideArtifact ? "side_result" : undefined,
      live,
      executing,
    };
  }

  const cat = toolCategory(line.tool.toolName);
  if (cat === "read") {
    if (toolShortName(line.tool.toolName) === "read_tool_artifact") {
      const artifactPath = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
      const path = isToolResultsArtifactPath(artifactPath) ? artifactPath : undefined;
      const fields = sideResultHarnessFields(line.tool, opts?.priorTools, t);
      return {
        cat: "read",
        tagLabel: tagLabelFor("tool"),
        verb: executing ? t("stream.sideResultReadingVerb") : t("stream.sideResultReadVerb"),
        name: fields.name,
        path,
        linkLead: "side_result",
        meta: fields.meta,
        live,
        executing,
      };
    }
    const readPath = exploreReadPathForLine(line) ?? pathFromLine(line);
    if (readPath && skillNameFromSkillMdPath(readPath)) return null;
    const pathLabel = readPath ? basename(readPath) || readPath : undefined;
    const argHint = truncate(summarizeArgs(line.tool.toolName, line.tool.argumentsJson), 64);
    const pending = t("stream.exploreWebTargetPending");
    const name = pathLabel || argHint || (live ? pending : toolDisplayLabel(line.tool.toolName, t));
    if (!readPath && !live && name === pending) return null;
    return {
      cat: "read",
      tagLabel: tagLabelFor("tool"),
      verb: executing ? t("stream.exploreReadingVerb") : t("stream.exploreReadVerb"),
      name,
      path: readPath,
      live,
      executing,
    };
  }

  if (cat === "shell") {
    const cmd = shellCommand(line.tool) || line.detail || line.label;
    return {
      cat: "shell",
      tagLabel: tagLabelFor("shell"),
      name: shellWhy(line.tool) ?? cmd,
      live,
      executing,
    };
  }

  if (cat === "write") {
    const path = line.path ?? toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
    const writeExecuting = line.kind === "tool-running";
    // 没有 path（参数被截断 / 解析不出目标）时回退到参数摘要：工具标签与动词同词（都是
    // 「编辑文件」），拿它当行名会渲染成 `Write · 编辑文件 编辑文件`，而摘要至少能看到目标文件的开头。
    // 规则与下面未识别工具的兜底一致（argsHint → detailHint → 标签）。
    const argsHint = truncate(summarizeArgs(line.tool.toolName, line.tool.argumentsJson), 120).trim();
    const detailHint = (line.detail ?? "").trim();
    return {
      cat: "write",
      tagLabel: tagLabelFor("write"),
      verb: writeExecuting ? t("stream.editing") : t("stream.editFile"),
      name: path
        ? basename(path)
        : argsHint || detailHint || toolDisplayLabel(line.tool.toolName, t),
      path: path ?? undefined,
      live: writeExecuting || Boolean(opts?.trailLive),
      executing: writeExecuting,
    };
  }

  // 未识别工具兜底（cat 既非 read/search/shell/write）：统一按 cat:"tool" 出 harness 行，
  // 不再掉回旧的 .activity-stream-line（未知工具此前永远化不了）。
  const fallbackLabel = toolDisplayLabel(line.tool.toolName, t);
  const argsHint = truncate(summarizeArgs(line.tool.toolName, line.tool.argumentsJson), 120).trim();
  const detailHint = (line.detail ?? "").trim();
  const fallbackName = argsHint || detailHint || fallbackLabel;
  return {
    cat: "tool",
    tagLabel: tagLabelFor("tool"),
    verb: fallbackName === fallbackLabel ? undefined : fallbackLabel,
    name: fallbackName,
    live,
    executing,
  };
}

/** Auto 工具空档「规划下一步…」尾行；与 Plan 阶段行分离。 */
export function buildNextStepHarnessModel(opts: { name: string; meta?: string; live: boolean }): HarnessStreamModel {
  return {
    cat: "next",
    tagLabel: tagLabelFor("next"),
    name: opts.name,
    meta: opts.meta,
    live: opts.live,
    executing: false,
  };
}

/** Parent-run wait row. Tag「等待」+ kind（Subagent / Shell）+ 目标名. */
export function buildWaitSubagentHarnessModel(opts: {
  tagLabel: string;
  kindLabel: string;
  name: string;
  meta?: string;
  live: boolean;
}): HarnessStreamModel {
  return {
    cat: "wait",
    tagLabel: opts.tagLabel,
    verb: opts.kindLabel,
    name: opts.name,
    meta: opts.meta,
    live: opts.live,
    executing: opts.live,
    linkLead: "subagent_wait",
  };
}

/** Plan mode phase row (drafting plan / creating todos). */
export function buildPlanPhaseHarnessModel(phaseLabel: string, live: boolean): HarnessStreamModel {
  return {
    cat: "plan",
    tagLabel: tagLabelFor("plan"),
    name: phaseLabel,
    live,
    executing: false,
  };
}

/** Todos accordion group head in activity stream. */
export function buildTodosGroupHarnessModel(opts: {
  progressLabel: string;
  currentHint?: string;
  live: boolean;
}): HarnessStreamModel {
  return {
    cat: "todos",
    tagLabel: tagLabelFor("todos"),
    name: opts.progressLabel,
    meta: opts.currentHint,
    live: opts.live,
  };
}

/** Single todo-started log line (in_progress); brand token same green as Todos group. */
export function buildTodoStartedHarnessModel(
  verb: string,
  taskContent: string,
  opts?: { meta?: string; live?: boolean },
): HarnessStreamModel {
  return {
    cat: "todos",
    tagLabel: "Todo",
    icon: "todoLine",
    verb,
    name: taskContent,
    meta: opts?.meta,
    live: opts?.live ?? false,
  };
}

/**
 * 一步跳过「开始待办」直接到终态的痕迹行（勾/叉 + 灰显）。
 *
 * 来源见 `TodoFinishedItem`：模型跳步（pending → completed）或续跑里出场即完成，
 * 这两类在 `todoStarted` 口径下没有行，不补就会「卡片里有、时间线上没有」。
 */
export function buildTodoFinishedHarnessModel(
  verb: string,
  taskContent: string,
  opts?: { meta?: string },
): HarnessStreamModel {
  return {
    cat: "todos",
    tagLabel: "Todo",
    icon: "todoCheck",
    verb,
    name: taskContent,
    meta: opts?.meta,
    live: false,
  };
}
