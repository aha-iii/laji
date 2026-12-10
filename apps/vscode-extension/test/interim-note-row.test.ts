import { describe, expect, it } from "vitest";

import type { RunItem } from "../src/shared/model";
import { buildActivityStreamBlocks } from "@laji/ui/activity-stream-pipeline";

const t = (key: string): string => key;
const tn = (key: string, n: number): string => `${key}:${n}`;

const readTool = (id: string, path: string, ms: number): RunItem => ({
  kind: "tool",
  id,
  callId: id,
  toolName: "builtin:read_file",
  argumentsJson: JSON.stringify({ path }),
  state: "ok",
  output: "",
  outputBytes: 0,
  durationMs: 1,
  startedAtMs: ms,
});

const DRAFT = "# 一图流：个人任务看板";

/** Conversation feed config: appendOnly false + interimOwnRow true. */
function conversationBlocks(items: RunItem[], extra: Record<string, unknown> = {}) {
  return buildActivityStreamBlocks(items, 2_000, "a-final", t, tn, {
    omitFinalAssistant: true,
    terminal: true,
    appendOnly: false,
    flatExplore: false,
    interimOwnRow: true,
    ...extra,
  });
}

const lineOf = (blocks: ReturnType<typeof conversationBlocks>, kind: string) =>
  blocks.filter((b) => b.kind === "line" && b.line.kind === kind).map((b) => (b as { line: { text?: string } }).line);

describe("Conversation timeline — interim prose owns a Note row, never the Think row", () => {
  it("keeps a mid-turn answer draft out of the Think row", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a-mid", text: DRAFT },
      readTool("t1", "SKILL.md", 100),
      { kind: "assistant", id: "a-final", text: DRAFT },
    ];
    const blocks = conversationBlocks(items);

    const interim = lineOf(blocks, "interim");
    expect(interim).toHaveLength(1);
    expect(interim[0]?.text).toContain(DRAFT);

    expect(lineOf(blocks, "reasoning")).toHaveLength(0);
  });

  it("keeps reasoning and interim as two separate rows", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先想一下要不要画图。", startedAtMs: 0 },
      readTool("t1", "SKILL.md", 100),
      { kind: "assistant", id: "a-mid", text: DRAFT },
      readTool("t2", "other.md", 200),
      { kind: "assistant", id: "a-final", text: DRAFT },
    ];
    const blocks = conversationBlocks(items);

    const reasoning = lineOf(blocks, "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]?.text).toBe("先想一下要不要画图。");

    const interim = lineOf(blocks, "interim");
    expect(interim).toHaveLength(1);
    expect(interim[0]?.text).toContain(DRAFT);
  });

  it("locks the legacy behaviour when interimOwnRow is off", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先想一下要不要画图。", startedAtMs: 0 },
      readTool("t1", "SKILL.md", 100),
      { kind: "assistant", id: "a-mid", text: DRAFT },
      readTool("t2", "other.md", 200),
      { kind: "assistant", id: "a-final", text: DRAFT },
    ];
    const legacy = buildActivityStreamBlocks(items, 2_000, "a-final", t, tn, {
      omitFinalAssistant: true,
      terminal: true,
      appendOnly: false,
      flatExplore: false,
    });

    expect(lineOf(legacy, "interim")).toHaveLength(0);
    expect(lineOf(legacy, "reasoning").some((l) => l.text?.includes(DRAFT))).toBe(true);
  });
});
