import {
  mcpToolParts,
  parseArgs,
  toolCategory,
  truncate,
} from "@laji/client-core/shared/args";
import type { RunItem, ToolItem } from "@laji/client-core/shared/model";

const SPILL_TOTAL_RE = /\[side output persisted: (\d+) bytes total\]/i;
const DEFAULT_ARTIFACT_CHAR_LIMIT = 8000;

type SideResultT = (key: string, vars?: Record<string, string | number>) => string;

export function parseSideSpillTotalBytes(text: string | undefined): number | undefined {
  if (!text?.trim()) return undefined;
  const m = text.match(SPILL_TOTAL_RE);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function priorToolsBefore(allRunItems: readonly RunItem[], tool: ToolItem): ToolItem[] {
  const out: ToolItem[] = [];
  for (const it of allRunItems) {
    if (it.kind !== "tool") continue;
    if (it.id === tool.id) break;
    out.push(it);
  }
  return out;
}

export function spillTotalBytesFromPriorTools(priorTools: readonly ToolItem[]): number | undefined {
  for (let i = priorTools.length - 1; i >= 0; i--) {
    const found = parseSideSpillTotalBytes(priorTools[i]!.output);
    if (found != null) return found;
  }
  return undefined;
}

function pickMcpEntityOrQuery(args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;
  for (const key of ["entity", "query"] as const) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return truncate(v.trim(), 48);
  }
  return undefined;
}

function originLabelFromSideEvidence(item: ToolItem | undefined): string | undefined {
  const label = item?.sideEvidence?.originLabel?.trim();
  return label ? truncate(label, 48) : undefined;
}

/** Human label for the clickable token — not a fixed string when MCP context exists. */
export function sideResultTargetLabel(
  tool: ToolItem | undefined,
  priorTools: readonly ToolItem[] | undefined,
  t: SideResultT,
): string {
  const fromSelf = originLabelFromSideEvidence(tool);
  if (fromSelf) return t("stream.sideResultTargetNamed", { name: fromSelf });

  const prior = priorTools ?? [];
  for (let i = prior.length - 1; i >= 0; i--) {
    const item = prior[i]!;
    const fromPrior = originLabelFromSideEvidence(item);
    if (fromPrior) return t("stream.sideResultTargetNamed", { name: fromPrior });
  }

  for (let i = prior.length - 1; i >= 0; i--) {
    const item = prior[i]!;
    if (toolCategory(item.toolName) !== "mcp") continue;
    const hint = pickMcpEntityOrQuery(parseArgs(item.argumentsJson));
    if (hint) return t("stream.sideResultTargetNamed", { name: hint });
    const parts = mcpToolParts(item.toolName);
    if (parts?.tool) return t("stream.sideResultTargetNamed", { name: parts.tool });
  }
  return t("stream.sideResultTarget");
}

export function formatSideResultChunkSize(limit: number, t: SideResultT): string {
  if (limit >= 1024) return `${Math.round(limit / 1024)} KB`;
  return t("stream.sideResultChunkChars", { n: limit });
}

/** e.g. 第 1 段 · 32 KB */
export function sideResultSegmentMeta(
  argumentsJson: string,
  t: SideResultT,
  opts?: { spillTotalBytes?: number },
): string {
  const v = parseArgs(argumentsJson);
  const offset = typeof v?.offset === "number" && v.offset >= 0 ? v.offset : 0;
  const limit =
    typeof v?.limit === "number" && v.limit > 0 ? v.limit : DEFAULT_ARTIFACT_CHAR_LIMIT;
  const page = Math.floor(offset / limit) + 1;
  const size = formatSideResultChunkSize(limit, t);
  const totalBytes = opts?.spillTotalBytes;
  if (totalBytes != null && totalBytes > limit) {
    const approxPages = Math.max(1, Math.ceil(totalBytes / limit));
    return t("stream.sideResultSegmentWithTotal", { page, size, total: approxPages });
  }
  return t("stream.sideResultSegmentHuman", { page, size });
}

export function sideResultHarnessFields(
  tool: ToolItem,
  priorTools: readonly ToolItem[] | undefined,
  t: SideResultT,
): { name: string; meta: string } {
  const spillFromEvidence = tool.sideEvidence?.totalBytes;
  const spillFromPrior = spillTotalBytesFromPriorTools(priorTools ?? []);
  const spillTotal =
    spillFromEvidence && spillFromEvidence > 0
      ? spillFromEvidence
      : spillFromPrior;
  return {
    name: sideResultTargetLabel(tool, priorTools, t),
    meta: sideResultSegmentMeta(tool.argumentsJson, t, { spillTotalBytes: spillTotal }),
  };
}
