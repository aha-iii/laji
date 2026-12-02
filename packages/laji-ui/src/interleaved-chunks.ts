import type { ModeSwitchItem, PlanItem, QuestionsItem, RunItem } from "@laji/client-core/shared/model";

/**
 * 活动流的「插入卡」分块：问答 / 模式切换 / 计划卡各自独占一块，其余 item 归流片段。
 *
 * **计划卡只走这条路径**：`buildStreamLines` 故意不产出 plan 行（计划卡由这里渲染），
 * 所以 `plan` 分支就是计划在时间线上的唯一锚点 —— 绕过或删掉它，整张计划卡会消失，
 * 只剩流式正文。
 */
export type InterleavedChunk =
  | { kind: "questions"; item: QuestionsItem }
  | { kind: "modeSwitch"; item: ModeSwitchItem }
  | { kind: "plan"; item: PlanItem }
  | { kind: "stream"; items: RunItem[] };

/** Stable React key for an interleaved chunk (index alone remounts on insert). */
export function interleavedChunkKey(chunk: InterleavedChunk, chunkIdx: number): string {
  if (chunk.kind === "questions") return `q-${chunk.item.id}`;
  if (chunk.kind === "modeSwitch") return `ms-${chunk.item.id}`;
  if (chunk.kind === "plan") return `p-${chunk.item.id}`;
  const first = chunk.items[0];
  return first ? `stream-${first.id}` : `stream-empty-${chunkIdx}`;
}

export function buildInterleavedChunks(items: RunItem[]): InterleavedChunk[] {
  const chunks: InterleavedChunk[] = [];
  let buf: RunItem[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    chunks.push({ kind: "stream", items: buf });
    buf = [];
  };
  for (const item of items) {
    if (item.kind === "questions") {
      flush();
      chunks.push({ kind: "questions", item });
    } else if (item.kind === "modeSwitch") {
      flush();
      chunks.push({ kind: "modeSwitch", item });
    } else if (item.kind === "plan") {
      flush();
      chunks.push({ kind: "plan", item });
    } else {
      buf.push(item);
    }
  }
  flush();
  return chunks;
}
