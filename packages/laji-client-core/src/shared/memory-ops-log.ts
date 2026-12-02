/** mens0 / Memory V3 audit JSONL (`memory-ops/<session>.jsonl`). */

export interface MemoryOpsRecord {
  ts_ms: number;
  seq: number;
  session_root: string;
  run_id: string;
  backend: string;
  kind: string;
  detail: Record<string, unknown>;
}

export interface MemoryOpsLoadResult {
  available: boolean;
  path: string | null;
  records: MemoryOpsRecord[];
}

export function parseMemoryOpsJsonl(text: string): MemoryOpsRecord[] {
  const out: MemoryOpsRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as MemoryOpsRecord;
      if (typeof row.seq === "number" && typeof row.kind === "string") {
        out.push(row);
      }
    } catch {
      /* skip */
    }
  }
  return out;
}

/** 记忆面板用的一行：这条操作是什么、为什么。 */
export interface MemoryOpRow {
  tsMs: number;
  runId: string;
  kind: string;
  summary: string;
}

/**
 * `kind` → 一行中文摘要。
 *
 * 口径与 Rust 侧 `crates/laji-core/src/memory_ops_log.rs` 的写入字段一一对应；
 * 新增 kind 时必须在这里补一条，否则面板只会显示一个光秃秃的名字。
 */
export function summarizeMemoryOp(row: MemoryOpsRecord): string {
  const detail = row.detail ?? {};
  const text = (key: string): string => (typeof detail[key] === "string" ? (detail[key] as string) : "");
  const num = (key: string): number => (typeof detail[key] === "number" ? (detail[key] as number) : 0);
  switch (row.kind) {
    case "inject": {
      const ids = Array.isArray(detail.entry_ids) ? (detail.entry_ids as unknown[]).length : 0;
      const chars = `${num("inject_chars")}/${num("max_chars")}`;
      return ids > 0 ? `注入 ${ids} 条（${chars} 字符）` : `注入记忆段（${chars} 字符）`;
    }
    case "recall":
      return `召回 semantic=${num("semantic_count")} episode=${num("episode_count")}`;
    case "commit_session":
      return text("title") ? `会话摘要入库：${text("title")}` : "会话摘要入库";
    case "extract":
      return text("backend") ? `终态抽取事实（${text("backend")}）` : "终态抽取事实";
    case "admission_reject":
      return `拒绝写入（${text("rule")}）：${text("reason")}`;
    case "profile_promote":
      return `画像归纳 ${num("promoted")}/${num("candidates")}`;
    case "consolidate":
      return `合并去重 ${num("revoked_duplicates")} 条`;
    default:
      return text("reason") || "";
  }
}

/** JSONL 记录 → 面板行（最新的在前，最多 `limit` 条）。 */
export function toMemoryOpRows(records: MemoryOpsRecord[], limit = 40): MemoryOpRow[] {
  return records
    .slice(-Math.max(1, limit))
    .reverse()
    .map((row) => ({
      tsMs: typeof row.ts_ms === "number" ? row.ts_ms : 0,
      runId: row.run_id ?? "",
      kind: row.kind,
      summary: summarizeMemoryOp(row),
    }));
}
