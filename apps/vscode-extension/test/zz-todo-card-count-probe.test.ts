import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION, type ConversationState, type RunEvent, type RunMeta } from "@laji/client-core/shared/model";
import { normalizeRunEvent } from "@laji/client-core/shared/events";
import { reduceConversation } from "@laji/client-core/shared/reducer";
import { todoPanelAnchorSource } from "@laji/ui/todo-panel-data";
import { buildActivityStreamBlocks } from "@laji/ui/activity-stream-pipeline";

/* 探针：这条会话里「Todos 卡片会被渲染几次」。
   对比两条独立判据 —— 时间线锚点（activity-stream-lines 实际插入的 todo-panel-anchor）
   与 兜底判据（todoPanelAnchorSource）；两者不一致就会渲染两张卡。 */

const DB = `${process.env.LOCALAPPDATA}\\laji\\state.db`;
const t = (key: string): string => key;
const tn = (key: string, n: number): string => `${key}:${n}`;

function toProto(row: { event_seq: number; timestamp_ms: number; payload_json: string }): unknown | null {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const type = payload["type"];
  if (typeof type !== "string") return null;
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) if (k !== "type") body[k] = v;
  return { event_seq: row.event_seq, timestamp_ms: row.timestamp_ms, payload: type, [type]: body };
}

function replay(db: DatabaseSync, id: string): ConversationState {
  const row = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(id) as Record<string, unknown>;
  const meta: RunMeta = {
    runId: id,
    prompt: String(row["user_prompt"] ?? ""),
    parentRunId: (row["parent_run_id"] as string | null) ?? null,
    mode: String(row["mode"] ?? "auto") as RunMeta["mode"],
    modelId: "",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: Number(row["created_at_ms"] ?? 0),
    replay: true,
  };
  let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: meta });
  const events = db
    .prepare("SELECT event_seq, timestamp_ms, payload_json FROM run_events WHERE run_id = ? ORDER BY event_seq")
    .all(id) as Array<{ event_seq: number; timestamp_ms: number; payload_json: string }>;
  for (const e of events) {
    const probe = toProto(e);
    if (!probe) continue;
    const ev = normalizeRunEvent(probe as never);
    if (!ev) continue;
    state = reduceConversation(state, { type: "runEvent", runId: id, event: ev as RunEvent });
  }
  return state;
}

describe("todo card render count probe", () => {
  it("counts TodoPanel render paths for session a19ccf35", () => {
    const db = new DatabaseSync(DB, { readOnly: true });
    const ids = (
      db.prepare("SELECT run_id FROM runs WHERE session_id LIKE ? ORDER BY created_at_ms").all("%a19ccf35%") as Array<{
        run_id: string;
      }>
    ).map((r) => r.run_id);
    console.log("runs:", ids.length, ids.map((i) => i.slice(0, 8)).join(","));
    for (const id of ids) {
      const run = replay(db, id).runs.find((r) => r.runId === id);
      if (!run) continue;
      const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
      const anchor = { anchored: false };
      const blocks = buildActivityStreamBlocks(run.items, Date.now(), null, t, tn, {
        terminal,
        allItems: run.items,
        todoPanelAnchor: anchor,
      });
      const kinds = blocks.flatMap((b) => ("items" in b ? (b.items as Array<{ kind: string }>) : [])).map((l) => l.kind);
      const panels = kinds.filter((k) => k === "todo-panel-anchor").length;
      const planned = run.items.filter((i) => i.kind === "plan").length;
      console.log(
        `[${id.slice(0, 8)}] status=${run.status} mode=${run.mode} todos=${run.todos.length} planItems=${planned} ` +
          `anchorSource=${JSON.stringify(todoPanelAnchorSource(run.items))} anchorPanels=${panels} ` +
          `todoStarted=${run.items.filter((i) => i.kind === "todoStarted").length} ` +
          `todoFinished=${run.items.filter((i) => i.kind === "todoFinished").length} ` +
          `settledUpdateTodos=${
            run.items.filter(
              (i) => i.kind === "tool" && i.toolName === "builtin:update_todos" && (i.state === "ok" || i.state === "failed"),
            ).length
          }`,
      );
    }
    expect(ids.length).toBeGreaterThan(0);
    db.close();
  });
});
