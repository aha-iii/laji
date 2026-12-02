import { beforeEach, describe, expect, it } from "vitest";

import type { UiMode } from "@laji/client-core/shared/model";
import type { SendOptions } from "@laji/client-core/shared/messages";
import {
  composerBusyBehavior,
  enqueueComposerItem,
  enqueueComposerItemFront,
  nextQueuedForSession,
  queuedForSession,
  readComposerQueue,
  resetComposerQueueStore,
  shiftComposerQueue,
} from "@laji/ui/composer-queue";

const item = (prompt: string) => ({
  prompt,
  mode: "auto" as UiMode,
  modelId: "auto",
  options: {} as SendOptions,
  preview: prompt,
});

beforeEach(() => {
  resetComposerQueueStore();
});

/**
 * 忙时行为三档：默认设置（queue + interrupt）必须是「立即发送并打断」，
 * 不能像旧逻辑那样被折成并行意图 —— 那样排队消息既不会发出也不会打断。
 */
describe("composerBusyBehavior", () => {
  it("maps the default settings (queue + interrupt) to interrupt", () => {
    expect(composerBusyBehavior("queue", "interrupt")).toBe("interrupt");
  });

  it("keeps queue + wait as plain waiting", () => {
    expect(composerBusyBehavior("queue", "wait")).toBe("wait");
  });

  it("treats the parallel busy policy as parallel regardless of send timing", () => {
    expect(composerBusyBehavior("parallel", "interrupt")).toBe("parallel");
    expect(composerBusyBehavior("parallel", "wait")).toBe("parallel");
  });

  it("falls back to waiting when settings are missing", () => {
    expect(composerBusyBehavior(undefined, undefined)).toBe("wait");
  });
});

describe("enqueueComposerItemFront", () => {
  it("puts the immediate send at the head of its own session only", () => {
    enqueueComposerItem("A", item("a1"));
    enqueueComposerItem("B", item("b1"));
    enqueueComposerItem("A", item("a2"));

    enqueueComposerItemFront("A", item("urgent"));

    expect(queuedForSession(readComposerQueue(), "A").map((q) => q.prompt)).toEqual(["urgent", "a1", "a2"]);
    expect(queuedForSession(readComposerQueue(), "B").map((q) => q.prompt)).toEqual(["b1"]);
  });

  it("starts a queue for a session that has none yet", () => {
    enqueueComposerItemFront("A", item("first"));

    expect(nextQueuedForSession(readComposerQueue(), "A")?.prompt).toBe("first");
  });
});

describe("shiftComposerQueue", () => {
  it("drains the head of one session in order and leaves others untouched", () => {
    enqueueComposerItemFront("A", item("urgent"));
    enqueueComposerItem("A", item("later"));
    enqueueComposerItem("B", item("other"));

    expect(shiftComposerQueue("A")?.prompt).toBe("urgent");
    expect(queuedForSession(readComposerQueue(), "A").map((q) => q.prompt)).toEqual(["later"]);
    expect(queuedForSession(readComposerQueue(), "B").map((q) => q.prompt)).toEqual(["other"]);
  });

  it("returns null once the session queue is empty", () => {
    expect(shiftComposerQueue("A")).toBeNull();
  });
});
