import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { ConversationState, RunEvent, RunMeta, RunView } from "../src/shared/model";
import { EMPTY_CONVERSATION } from "../src/shared/model";
import { normalizeRunEvent } from "../src/shared/events";
import { reduceConversation } from "../src/shared/reducer";
import { continuePauseCheckpoints, mergeContinueChainRun } from "../src/shared/run-continue";

const DB = `${process.env.LOCALAPPDATA}\\laji\\state.db`;
const STATUS: Record<number, string> = {
  1: "created",
  2: "executing",
  3: "awaiting",
  4: "completed",
  5: "failed",
  6: "cancelled",
};

function chain(db: DatabaseSync, from: string, depth = 6): string[] {
  const ids: string[] = [];
  let id: string | null = from;
  while (id && ids.length < depth) {
    ids.push(id);
    id = (db.prepare("SELECT parent_run_id FROM runs WHERE run_id = ?").get(id) as { parent_run_id: string | null } | undefined)?.parent_run_id ?? null;
  }
  return ids;
}

/** DB 行格式 → 客户端 `RunEventProto` 形状：oneof 名放 `payload`，字段平铺进同名成员。 */
function toProto(row: { event_seq: number; timestamp_ms: number; payload_json: string }): unknown | null {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const type = payload["type"];
  if (typeof type !== "string") return null;
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) if (k !== "type") body[k] = v;
  return { event_seq: row.event_seq, timestamp_ms: row.timestamp_ms, payload: type, [type]: body };
}

function replay(db: DatabaseSync, id: string, seedExplicit: string[]): ConversationState {
  const row = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(id) as Record<string, unknown>;
  const meta: RunMeta = {
    runId: id,
    prompt: String(row["user_prompt"] ?? ""),
    parentRunId: (row["parent_run_id"] as string | null) ?? null,
    mode: "auto",
    modelId: "",
    explicitPaths: seedExplicit,
    openFilesCount: 0,
    selection: null,
    createdAtMs: Number(row["created_at_ms"] ?? 0),
    replay: true,
  };
  let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: meta });
  const events = db
    .prepare("SELECT event_seq, timestamp_ms, payload_json FROM run_events WHERE run_id = ? ORDER BY event_seq")
    .all(id) as Array<{ event_seq: number; timestamp_ms: number; payload_json: string }>;
  let dropped = 0;
  for (const e of events) {
    const probe = toProto(e);
    if (!probe) continue;
    const ev = normalizeRunEvent(probe as never);
    if (!ev) {
      dropped += 1;
      continue;
    }
    state = reduceConversation(state, { type: "runEvent", runId: id, event: ev as RunEvent });
  }
  (state as ConversationState & { __dropped?: number }).__dropped = dropped;
  return state;
}

describe("replay probe", () => {
  it("shows what the client computes for the 黄山 resume chain", () => {
    const db = new DatabaseSync(DB, { readOnly: true });
    const ids = chain(db, "10b1bb2a-2c12-48b4-8ec2-d3e406317937");
    const runs: RunView[] = [];
    for (const id of ids) {
      const state = replay(db, id, []);
      const run = state.runs.find((r) => r.runId === id)!;
      runs.push(run);
      const dropped = (state as ConversationState & { __dropped?: number }).__dropped ?? 0;
      console.log(
        `[${id.slice(0, 8)}] status=${run.status} droppedEvents=${dropped} prompt="${run.prompt.slice(0, 24)}" explicitPaths=${JSON.stringify(run.explicitPaths)}`,
      );
    }
    const anchor = runs[0]!;
    const cps = continuePauseCheckpoints(anchor.runId, runs);
    console.log("checkpoints:", JSON.stringify(cps.map((c) => ({ follow: c.savedFollowUp, att: c.savedAttachments, continued: c.continued, active: c.active }))));
    console.log("merged explicitPaths:", JSON.stringify(mergeContinueChainRun(anchor, runs).explicitPaths));
    expect(runs.length).toBeGreaterThan(0);
    db.close();
  });
});
