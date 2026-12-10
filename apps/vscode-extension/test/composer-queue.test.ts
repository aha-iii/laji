// The composer is one component shared by every session, so its follow-up queue
// has to be keyed by session. These cases cover cross-session leaks, idle
// detection, and the module store surviving unmount during sidebar loads.

import { describe, expect, it, beforeEach } from "vitest";

import {
  enqueueComposerItem,
  nextQueuedForSession,
  queuedForSession,
  readComposerQueue,
  resetComposerQueueStore,
  sessionWentIdle,
  shiftComposerQueue,
  clearComposerQueueSession,
  updateComposerQueueItem,
  queuePreviewText,
} from "../../../packages/laji-ui/src/composer-queue";

const QUEUE = [
  { id: 1, sessionId: "run-a", prompt: "a", mode: "auto" as const, modelId: "", options: {}, preview: "a" },
  { id: 2, sessionId: "run-b", prompt: "b", mode: "auto" as const, modelId: "", options: {}, preview: "b" },
  { id: 3, sessionId: "run-a", prompt: "c", mode: "auto" as const, modelId: "", options: {}, preview: "c" },
];

describe("composer follow-up queue", () => {
  beforeEach(() => resetComposerQueueStore());

  it("lists only the entries typed in the session on screen", () => {
    expect(queuedForSession(QUEUE, "run-a").map((q) => q.id)).toEqual([1, 3]);
    expect(queuedForSession(QUEUE, "run-b").map((q) => q.id)).toEqual([2]);
  });

  it("keeps a session's queue while another one is displayed", () => {
    expect(queuedForSession(QUEUE, "run-a").some((q) => q.id === 2)).toBe(false);
    expect(queuedForSession(QUEUE, "run-b").map((q) => q.id)).toEqual([2]);
  });

  it("sends the next entry of the displayed session, not the oldest overall", () => {
    expect(nextQueuedForSession(QUEUE, "run-b")?.id).toBe(2);
    expect(nextQueuedForSession(QUEUE, "run-c")).toBeNull();
  });

  it("reports idle only when the same session stops running", () => {
    const seen = new Map<string, boolean>();
    expect(sessionWentIdle(seen, "run-a", true)).toBe(false);
    expect(sessionWentIdle(seen, "run-a", false)).toBe(true);
  });

  it("does not report idle when the user opens another session that is not running", () => {
    const seen = new Map<string, boolean>();
    sessionWentIdle(seen, "run-a", true);
    expect(sessionWentIdle(seen, "run-b", false)).toBe(false);
    expect(sessionWentIdle(seen, "run-a", false)).toBe(true);
  });
});

describe("composer queue store", () => {
  beforeEach(() => resetComposerQueueStore());

  it("keeps queued items after the store is read again (simulates Composer remount)", () => {
    enqueueComposerItem("run-a", {
      prompt: "3+3=?",
      mode: "auto",
      modelId: "",
      options: { attachActiveFile: false, attachSelection: false },
      preview: "3+3=?",
    });
    expect(queuedForSession(readComposerQueue(), "run-a")).toHaveLength(1);
    expect(queuedForSession(readComposerQueue(), "run-b")).toHaveLength(0);
    expect(queuedForSession(readComposerQueue(), "run-a")[0]?.preview).toBe("3+3=?");
  });

  it("shifts only the requested session's head", () => {
    enqueueComposerItem("run-a", {
      prompt: "first",
      mode: "auto",
      modelId: "",
      options: {},
      preview: "first",
    });
    enqueueComposerItem("run-b", {
      prompt: "other",
      mode: "auto",
      modelId: "",
      options: {},
      preview: "other",
    });
    expect(shiftComposerQueue("run-a")?.preview).toBe("first");
    expect(queuedForSession(readComposerQueue(), "run-b")).toHaveLength(1);
    expect(queuedForSession(readComposerQueue(), "run-a")).toHaveLength(0);
  });

  it("updateComposerQueueItem rewrites prompt and preview", () => {
    enqueueComposerItem("run-a", {
      prompt: "old",
      mode: "auto",
      modelId: "",
      options: {},
      preview: "old",
    });
    const id = readComposerQueue()[0]!.id;
    updateComposerQueueItem(id, "new prompt");
    expect(readComposerQueue()[0]?.prompt).toBe("new prompt");
    expect(readComposerQueue()[0]?.preview).toBe(queuePreviewText("new prompt"));
  });

  it("clearComposerQueueSession drops only that session's rows", () => {
    enqueueComposerItem("run-a", {
      prompt: "a",
      mode: "auto",
      modelId: "",
      options: {},
      preview: "a",
    });
    enqueueComposerItem("run-b", {
      prompt: "b",
      mode: "auto",
      modelId: "",
      options: {},
      preview: "b",
    });
    clearComposerQueueSession("run-a");
    expect(queuedForSession(readComposerQueue(), "run-a")).toHaveLength(0);
    expect(queuedForSession(readComposerQueue(), "run-b")).toHaveLength(1);
  });
});
