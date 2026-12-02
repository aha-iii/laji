import {
  bindSubagentsToSpawnTools,
  delegatedSubagentMirrorRuns,
  parseSpawnSubagentOutput,
} from "@laji/client-core/shared/reducer";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { RunItem, RunStatus, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";
import { isSpawnSubagentToolName } from "@laji/client-core/shared/subagent-spawn";

export { bindSubagentsToSpawnTools, parseSpawnSubagentOutput };

export interface SpawnSubagentArgs {
  kind?: string;
  task?: string;
  /** Short UI label from spawn tool (`description`); preferred over truncated `task`. */
  description?: string;
  /** Installed expert id (`SubagentSpawnRequest.agent`). */
  agent?: string;
  /** `sync` | `async` on `builtin:subagent`; legacy tools imply mode from tool name. */
  mode?: string;
}

export interface SubagentDelegateGroup {
  id: string;
  spawnTool?: ToolItem;
  /** All spawn tools coalesced into this block (multi-spawn turns). */
  spawnTools?: ToolItem[];
  subagents: SubagentItem[];
  description: string;
  subagentKind: string;
}

export type RunStreamSegment =
  | { kind: "stream"; items: RunItem[] }
  | { kind: "delegate"; group: SubagentDelegateGroup };

export function isSpawnSubagentTool(item: RunItem): item is ToolItem {
  return item.kind === "tool" && isSpawnSubagentToolName(item.toolName);
}

/**
 * 终态单调（terminal absorbs）：任一来源已经是终态，该 run 就是终态，任何后到的非终态
 * 都不得把它拉回进行中。优先级 = 镜像子 run 终态 > 时间线 item 终态 > 镜像非终态 > item 非终态。
 *
 * 为什么必须单调：子代理的状态有两条互不相干的通道 —— 父流上的 `subagentFinished`
 * （写进 `SubagentItem.status`，终态可靠）与镜像子 run 自己的 `RunStatus`（实时但可断）。
 * 此前「镜像无脑优先」意味着镜像流一断，冻结的非终态就永久压住父流已到手的终态，
 * 卡片于是永远转圈。终态一经确认即吸收，是唯一能同时容纳两条通道的仲裁规则。
 */
export function resolveStatusMonotonic(itemStatus: RunStatus, childStatus?: RunStatus): RunStatus {
  if (childStatus !== undefined && isTerminalStatus(childStatus)) return childStatus;
  if (isTerminalStatus(itemStatus)) return itemStatus;
  if (childStatus !== undefined) return childStatus;
  return itemStatus;
}

export function parseSpawnSubagentArgs(argumentsJson: string): SpawnSubagentArgs {
  try {
    const raw = JSON.parse(argumentsJson) as {
      kind?: string;
      task?: string;
      description?: string;
      agent?: string;
      mode?: string;
    };
    return {
      kind: typeof raw.kind === "string" ? raw.kind : undefined,
      task: typeof raw.task === "string" ? raw.task : undefined,
      description: typeof raw.description === "string" ? raw.description : undefined,
      agent: typeof raw.agent === "string" ? raw.agent : undefined,
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
    };
  } catch {
    const trimmed = argumentsJson.trim();
    return trimmed ? { task: trimmed } : {};
  }
}

function uniqueSubagentKinds(subagents: SubagentItem[]): string[] {
  const out: string[] = [];
  for (const row of subagents) {
    const kind = row.subagentKind.trim() || "subagent";
    if (!out.includes(kind)) out.push(kind);
  }
  return out;
}

/** One-line batch summary for the delegate accordion (not full task prompts). */
export function delegateGroupSummary(subagents: SubagentItem[]): string {
  if (subagents.length <= 1) return "";
  return uniqueSubagentKinds(subagents).join(" + ");
}

function buildDelegateMeta(spawnTool: ToolItem | undefined, subagents: SubagentItem[]): Pick<SubagentDelegateGroup, "description" | "subagentKind"> {
  const kinds = uniqueSubagentKinds(subagents);
  const subagentKind = kinds[0] ?? "";
  if (subagents.length <= 1) {
    if (spawnTool) {
      const args = parseSpawnSubagentArgs(spawnTool.argumentsJson);
      return { description: "", subagentKind: args.kind ?? subagentKind };
    }
    return { description: "", subagentKind: subagents[0]?.subagentKind ?? "" };
  }
  return { description: delegateGroupSummary(subagents), subagentKind };
}

function spawnToolsOf(group: SubagentDelegateGroup): ToolItem[] {
  if (group.spawnTools && group.spawnTools.length > 0) return group.spawnTools;
  return group.spawnTool ? [group.spawnTool] : [];
}

function subagentStatusFromSpawnTool(tool: ToolItem): RunStatus {
  if (tool.state === "running") return "executing";
  if (tool.state === "awaiting") return "awaiting";
  if (tool.state === "failed") return "failed";
  const output = tool.output.toLowerCase();
  if (output.includes("cancelled")) return "cancelled";
  if (output.includes("failed")) return "failed";
  if (tool.state === "ok" && parseSpawnSubagentOutput(tool.output)) {
    return output.includes("completed") ? "completed" : "executing";
  }
  return tool.state === "ok" ? "completed" : "executing";
}

function syntheticSubagentFromSpawnTool(tool: ToolItem): SubagentItem | null {
  const args = parseSpawnSubagentArgs(tool.argumentsJson);
  const childRunId = parseSpawnSubagentOutput(tool.output) ?? "";
  const task = args.task?.trim() || "";
  const subagentKind = args.kind ?? "";
  if (!task && !childRunId) return null;
  return {
    kind: "subagent",
    id: childRunId ? `sub-${childRunId}` : tool.id,
    childRunId,
    task,
    subagentKind,
    status: subagentStatusFromSpawnTool(tool),
    summaryLen: 0,
  };
}

function subagentRowKey(item: SubagentItem): string {
  const child = item.childRunId.trim();
  return child ? child : item.id;
}

/** Merge timeline subagent rows with spawn-tool placeholders (before SubagentStarted lands). */
function resolveDelegateSubagents(spawnTools: ToolItem[], subagents: SubagentItem[]): SubagentItem[] {
  const out = subagents.map((row) => ({ ...row }));
  const usedSubagent = new Set<number>();
  const usedSpawn = new Set<number>();

  const bindSpawn = (toolIndex: number, subagentIndex: number) => {
    usedSpawn.add(toolIndex);
    usedSubagent.add(subagentIndex);
    const tool = spawnTools[toolIndex]!;
    const synthetic = syntheticSubagentFromSpawnTool(tool);
    if (!synthetic) return;
    const row = out[subagentIndex]!;
    out[subagentIndex] = {
      ...row,
      childRunId: row.childRunId.trim() || synthetic.childRunId,
      id: row.childRunId.trim() ? row.id : synthetic.childRunId ? `sub-${synthetic.childRunId}` : row.id,
      task: row.task.trim() || synthetic.task,
      subagentKind: row.subagentKind || synthetic.subagentKind,
      // 终态单调：spawn 工具的推断状态（多为 executing）不得把已到手的终态拉回来。
      status: resolveStatusMonotonic(row.status, synthetic.status),
    };
  };

  spawnTools.forEach((tool, toolIndex) => {
    const childRunId = parseSpawnSubagentOutput(tool.output);
    if (!childRunId) return;
    const subagentIndex = out.findIndex(
      (row, rowIndex) => !usedSubagent.has(rowIndex) && row.childRunId.trim() === childRunId,
    );
    if (subagentIndex >= 0) bindSpawn(toolIndex, subagentIndex);
  });

  spawnTools.forEach((tool, toolIndex) => {
    if (usedSpawn.has(toolIndex)) return;
    const args = parseSpawnSubagentArgs(tool.argumentsJson);
    const task = args.task?.trim() ?? "";
    const kind = args.kind ?? "";
    const subagentIndex = out.findIndex((row, rowIndex) => {
      if (usedSubagent.has(rowIndex)) return false;
      if (task !== "" && row.task.trim() !== task) return false;
      if (kind !== "" && row.subagentKind !== kind) return false;
      return task !== "" || kind !== "";
    });
    if (subagentIndex >= 0) bindSpawn(toolIndex, subagentIndex);
  });

  spawnTools.forEach((tool, toolIndex) => {
    if (usedSpawn.has(toolIndex)) return;
    const synthetic = syntheticSubagentFromSpawnTool(tool);
    if (!synthetic) return;
    const key = subagentRowKey(synthetic);
    if (out.some((row) => subagentRowKey(row) === key)) return;
    out.push(synthetic);
  });

  return out;
}

function mergeDelegateGroups(a: SubagentDelegateGroup, b: SubagentDelegateGroup): SubagentDelegateGroup {
  const spawnTools = [...spawnToolsOf(a), ...spawnToolsOf(b)];
  const subagents = resolveDelegateSubagents(spawnTools, [...a.subagents, ...b.subagents]);
  const spawnTool = spawnTools[0];
  const meta = buildDelegateMeta(spawnTool, subagents);
  return { id: a.id, spawnTool, spawnTools, subagents, ...meta };
}

function coalesceAdjacentDelegateSegments(segments: RunStreamSegment[]): RunStreamSegment[] {
  const out: RunStreamSegment[] = [];
  for (const seg of segments) {
    if (seg.kind !== "delegate") {
      out.push(seg);
      continue;
    }
    const prev = out[out.length - 1];
    if (prev?.kind === "delegate") {
      out[out.length - 1] = { kind: "delegate", group: mergeDelegateGroups(prev.group, seg.group) };
    } else {
      out.push(seg);
    }
  }
  return out;
}

/** True while any subagent in the group is still running — the batch boundary test. */
function delegateGroupIsLive(group: SubagentDelegateGroup): boolean {
  return group.subagents.some((row) => isSubagentRunning(row.status));
}

/**
 * One「委派子任务」accordion per live batch — blocks split by thought/stream rows stay together while
 * the batch still has a running subagent; once every subagent in a batch reached a terminal state,
 * the next delegate block opens a new accordion instead of folding into the earlier one.
 */
function mergeAllDelegateSegments(segments: RunStreamSegment[]): RunStreamSegment[] {
  // Base layer: adjacent delegate blocks (parallel spawns) always read as one accordion.
  const coalesced = coalesceAdjacentDelegateSegments(segments);
  const delegateGroups: SubagentDelegateGroup[] = [];
  for (const seg of coalesced) {
    if (seg.kind === "delegate") delegateGroups.push(seg.group);
  }
  if (delegateGroups.length <= 1) return coalesced;

  const batches: { group: SubagentDelegateGroup; count: number }[] = [];
  for (const group of delegateGroups) {
    const current = batches[batches.length - 1];
    if (current && delegateGroupIsLive(current.group)) {
      current.group = mergeDelegateGroups(current.group, group);
      current.count += 1;
    } else {
      batches.push({ group, count: 1 });
    }
  }

  const out: RunStreamSegment[] = [];
  let batchIndex = 0;
  let placed = false;
  let remaining = batches[0]!.count;
  for (const seg of coalesced) {
    if (seg.kind === "delegate") {
      if (remaining > 0) {
        if (!placed) {
          out.push({ kind: "delegate", group: batches[batchIndex]!.group });
          placed = true;
        }
        remaining -= 1;
        if (remaining === 0) {
          batchIndex += 1;
          placed = false;
          remaining = batchIndex < batches.length ? batches[batchIndex]!.count : 0;
        }
      }
      continue;
    }
    out.push(seg);
  }
  return out;
}

function collectDelegateGroup(items: RunItem[], start: number): { group: SubagentDelegateGroup; next: number } {
  let i = start;
  const spawnTools: ToolItem[] = [];
  while (i < items.length && isSpawnSubagentTool(items[i]!)) {
    spawnTools.push(items[i] as ToolItem);
    i++;
  }
  const subagents: SubagentItem[] = [];
  while (i < items.length && items[i]!.kind === "subagent") {
    subagents.push(items[i] as SubagentItem);
    i++;
  }
  const resolved = resolveDelegateSubagents(spawnTools, subagents);
  const spawnTool = spawnTools[0];
  const meta = buildDelegateMeta(spawnTool, resolved);
  const id = spawnTool?.id ?? resolved[0]?.id ?? `delegate-${start}`;
  return {
    group: { id, spawnTool, spawnTools, subagents: resolved, ...meta },
    next: i,
  };
}

/**
 * Keep delegate row status in sync with mirrored child runs (modal and index share one source).
 *
 * ⚠️ 必须走终态单调：父流 `subagentFinished` 已经把终态写进 row.status，而镜像子 run 的
 * `RunStatus` 只在自己那条流上来 —— 镜像流断掉时它冻结在 executing，无脑覆盖就等于
 * 用一份旧快照抹掉权威终态，卡片于是永久停在「进行中」。这正是僵尸卡的成因。
 */
function syncSubagentItemFromChildRun(row: SubagentItem, child: RunView): SubagentItem {
  const childRunId = row.childRunId.trim() || child.runId;
  return { ...row, childRunId, status: resolveStatusMonotonic(row.status, child.status) };
}

function spawnToolIndicatesFailure(tool: ToolItem): boolean {
  if (tool.state === "failed") return true;
  if (tool.state !== "ok") return false;
  if (parseSpawnSubagentOutput(tool.output)) return false;
  const out = tool.output.trim();
  return out.length > 0 && !out.startsWith("[sub-agent");
}

/** Mirror run status hint — `endedAtMs` lands before `RunStatus` on the mirror stream. */
function mirrorStatusHint(childRun: RunView): RunStatus {
  if (!isTerminalStatus(childRun.status) && childRun.endedAtMs != null && childRun.endedAtMs > 0) {
    if (childRun.status === "failed" || childRun.error) return "failed";
    if (childRun.status === "cancelled") return "cancelled";
    return "completed";
  }
  return childRun.status;
}

/** Status for delegate row chrome — 终态单调；非终态永不覆盖终态，也不覆盖 spawn 工具的显式失败。 */
export function resolveSubtaskRowStatus(item: SubagentItem, childRun?: RunView, spawnTool?: ToolItem): RunStatus {
  const status = childRun ? resolveStatusMonotonic(item.status, mirrorStatusHint(childRun)) : item.status;
  if (isTerminalStatus(status)) return status;
  if (spawnTool && spawnToolIndicatesFailure(spawnTool)) return "failed";
  return status;
}

function mirrorForSubagentRow(
  row: SubagentItem,
  mirrors: readonly RunView[],
  index: number,
  allRuns: readonly RunView[],
  parentRunId: string,
): RunView | undefined {
  const childRunId = row.childRunId.trim();
  if (childRunId) {
    const byId = mirrors.find((m) => m.runId === childRunId) ?? allRuns.find((m) => m.runId === childRunId);
    if (byId) return byId;
  }
  const task = row.task.trim();
  if (task) {
    const scope = mirrors.length > 0 ? mirrors : delegateChildrenForParent(parentRunId, allRuns);
    const matches = scope.filter((r) => tasksMatchForDelegate(task, r.prompt));
    if (matches.length === 1) return matches[0];
  }
  // 同上：行号兜底只在已确认的委派子 run 上成立，未分类候选一律不做行号猜测。
  return index >= 0 && index < mirrors.length ? mirrors[index] : undefined;
}

/** Fill missing rows from child runs registered on the session (stream can lag SubagentStarted). */
export function enrichDelegateGroupWithChildRuns(
  group: SubagentDelegateGroup,
  parentRunId: string,
  runs: readonly RunView[],
): SubagentDelegateGroup {
  const parent = parentRunId.trim();
  if (!parent) return group;

  const spawnTools = spawnToolsOf(group);
  let subagents = resolveDelegateSubagents(spawnTools, group.subagents);
  const mirrors = delegatedSubagentMirrorRuns(parent, runs);
  const knownChildIds = new Set(subagents.map((s) => s.childRunId.trim()).filter(Boolean));

  // Only attach mirrors spawned by tools in THIS delegate group — never all session children.
  for (const tool of spawnTools) {
    const childRunId = parseSpawnSubagentOutput(tool.output)?.trim() ?? "";
    if (!childRunId || knownChildIds.has(childRunId)) continue;
    const child = mirrors.find((m) => m.runId === childRunId);
    if (!child) continue;
    subagents.push({
      kind: "subagent",
      id: `sub-${childRunId}`,
      childRunId,
      task: subtaskDisplayTitle(child.prompt),
      subagentKind: "",
      status: child.status,
      summaryLen: 0,
    });
    knownChildIds.add(childRunId);
  }

  subagents = resolveDelegateSubagents(spawnTools, subagents);
  subagents = subagents.map((row, index) => {
    const mirror = mirrorForSubagentRow(row, mirrors, index, runs, parent);
    return mirror ? syncSubagentItemFromChildRun(row, mirror) : row;
  });
  const spawnTool = spawnTools[0];
  const meta = buildDelegateMeta(spawnTool, subagents);
  return { ...group, spawnTool, spawnTools, subagents, ...meta };
}

/** Split run items into stream chunks and delegate groups (spawn + subagents), preserving daemon order. */
export function segmentRunItemsForStream(items: RunItem[]): RunStreamSegment[] {
  const bound = bindSubagentsToSpawnTools(items);
  const out: RunStreamSegment[] = [];
  let buffer: RunItem[] = [];
  let i = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    out.push({ kind: "stream", items: buffer });
    buffer = [];
  };

  while (i < bound.length) {
    const item = bound[i]!;
    if (isSpawnSubagentTool(item) || item.kind === "subagent") {
      flush();
      const { group, next } = collectDelegateGroup(bound, i);
      out.push({ kind: "delegate", group });
      i = next;
      continue;
    }
    buffer.push(item);
    i++;
  }
  flush();
  return mergeAllDelegateSegments(out);
}

export function isSubagentRunning(status: SubagentItem["status"]): boolean {
  return status === "executing" || status === "created" || status === "awaiting";
}

function subtaskRunIdHints(item: SubagentItem, spawnTool?: ToolItem): string[] {
  const hints: string[] = [];
  const fromItem = item.childRunId.trim();
  if (fromItem) hints.push(fromItem);
  if (spawnTool) {
    const fromSpawn = parseSpawnSubagentOutput(spawnTool.output)?.trim() ?? "";
    if (fromSpawn) hints.push(fromSpawn);
  }
  return hints;
}

/** Resolve the child run id for open/cancel when timeline `childRunId` lags spawn tool output. */
export function resolveSubtaskActionRunId(
  item: SubagentItem,
  childRun: RunView | undefined,
  spawnTool?: ToolItem,
  opts?: ResolveSubtaskChildRunOpts,
  runs?: readonly RunView[],
): string {
  const fromChild = childRun?.runId.trim() ?? "";
  if (fromChild) return fromChild;
  for (const id of subtaskRunIdHints(item, spawnTool)) {
    if (id) return id;
  }
  if (runs && opts?.parentRunId) {
    const matched = resolveSubtaskChildRun(item, runs, spawnTool, opts);
    if (matched?.runId.trim()) return matched.runId.trim();
  }
  return "";
}

/** Match a delegate row to its spawn tool (needed when multiple spawns share one accordion). */
export function resolveSpawnToolForSubagent(item: SubagentItem, spawnTools: ToolItem[]): ToolItem | undefined {
  if (spawnTools.length === 0) return undefined;
  if (spawnTools.length === 1) return spawnTools[0];
  const childId = item.childRunId.trim();
  if (childId) {
    for (const tool of spawnTools) {
      if (parseSpawnSubagentOutput(tool.output) === childId) return tool;
    }
  }
  const task = item.task.trim();
  if (task) {
    const prefixLen = Math.min(48, task.length);
    const prefix = task.slice(0, prefixLen);
    for (const tool of spawnTools) {
      const args = parseSpawnSubagentArgs(tool.argumentsJson);
      const toolTask = args.task?.trim() ?? "";
      if (!toolTask) continue;
      if (toolTask === task) return tool;
      if (prefix.length >= 16 && toolTask.slice(0, prefixLen) === prefix) return tool;
    }
  }
  return undefined;
}

/** One spawn tool per delegate row — index order when ids/tasks have not landed yet. */
export function resolveSpawnToolForDelegateRow(
  item: SubagentItem,
  spawnTools: ToolItem[],
  index: number,
): ToolItem | undefined {
  if (spawnTools.length === 0) return undefined;
  if (spawnTools.length === 1) return spawnTools[0];
  return resolveSpawnToolForSubagent(item, spawnTools) ?? spawnTools[index] ?? spawnTools[0];
}

export interface ResolveSubtaskChildRunOpts {
  parentRunId?: string;
  /** Row index within the delegate accordion (fallback when ids lag SubagentStarted). */
  index?: number;
}

function parentDelegateMirrorRuns(parentRunId: string, runs: readonly RunView[]): RunView[] {
  return delegatedSubagentMirrorRuns(parentRunId, runs).sort(
    (a, b) => a.createdAtMs - b.createdAtMs || a.runId.localeCompare(b.runId),
  );
}

/** Parent-linked runs before mirror classification / SubagentStarted lands on the timeline row. */
function parentLinkedChildRuns(parentRunId: string, runs: readonly RunView[]): RunView[] {
  const parent = parentRunId.trim();
  if (!parent) return [];
  return runs
    .filter((r) => r.parentRunId === parent && r.parallel !== true)
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.runId.localeCompare(b.runId));
}

function delegateChildrenForParent(parentRunId: string, runs: readonly RunView[]): RunView[] {
  const mirrors = parentDelegateMirrorRuns(parentRunId, runs);
  return mirrors.length > 0 ? mirrors : parentLinkedChildRuns(parentRunId, runs);
}

function tasksMatchForDelegate(rowTask: string, childPrompt: string): boolean {
  const task = subtaskDisplayTitle(rowTask, 512).trim();
  const prompt = subtaskDisplayTitle(childPrompt, 512).trim();
  if (!task || !prompt) return false;
  if (task === prompt) return true;
  const prefixLen = Math.min(48, task.length, prompt.length);
  if (prefixLen < 8) return false;
  const prefix = task.slice(0, prefixLen);
  return (
    prompt.slice(0, prefixLen) === prefix ||
    prompt.startsWith(prefix) ||
    task.startsWith(prompt.slice(0, prefixLen))
  );
}

/** Match a delegate row to a session child run when `childRunId` is still empty on the timeline item. */
export function resolveSubtaskChildRun(
  item: SubagentItem,
  runs: readonly RunView[],
  spawnTool?: ToolItem,
  opts?: ResolveSubtaskChildRunOpts,
): RunView | undefined {
  for (const id of subtaskRunIdHints(item, spawnTool)) {
    const byId = runs.find((r) => r.runId === id);
    if (byId) return byId;
  }
  const task = item.task.trim();
  if (task) {
    const scope = opts?.parentRunId ? delegateChildrenForParent(opts.parentRunId, runs) : [...runs];
    const matches = scope.filter((r) => tasksMatchForDelegate(task, r.prompt));
    if (matches.length === 1) return matches[0];
  }
  const parent = opts?.parentRunId?.trim();
  const index = opts?.index;
  if (parent && index !== undefined && index >= 0) {
    // 行号兜底只信「已被确认为委派子 run」的候选（mirrors）。`parentLinkedChildRuns` 只按
    // 父子关系取候选，而用户的续跑轮与子 run 共享同一个父 run，用行号去索引它就会把用户
    // 那一轮的结论贴到子任务卡片上。宁可退到中性态（见卡片的内容门禁），也不猜一个别的 run。
    const mirrors = parentDelegateMirrorRuns(parent, runs);
    if (index < mirrors.length) return mirrors[index];
  }
  return undefined;
}

export { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";
