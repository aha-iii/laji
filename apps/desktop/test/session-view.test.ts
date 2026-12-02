import { describe, expect, it } from "vitest";

import type { ConversationState, RunMeta } from "@laji/client-core/shared/model";
import { reduceConversation } from "@laji/client-core/shared/reducer";

import {
  EMPTY_SESSION_VIEW,
  isSessionDraft,
  sessionPane,
  sessionViewMatchesConversation,
  sessionViewShowsChat,
  sidebarActiveId,
} from "../src/shared/session-view";
import { draftFrame, errorFrame, loadingFrame, readyFrame } from "../src/main/timeline/contract";

const EMPTY: ConversationState = { runs: [] };

function meta(runId: string, parentRunId: string | null = null): RunMeta {
  return {
    runId,
    prompt: runId,
    parentRunId,
    mode: "agent",
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: true,
  };
}

/** Build a timeline the same way the reducer does at runtime — no hand-written run rows. */
function timeline(...runs: RunMeta[]): ConversationState {
  return runs.reduce<ConversationState>(
    (conv, run) => reduceConversation(conv, { type: "runCreated", run }),
    EMPTY,
  );
}

describe("session-view helpers", () => {
  it("sidebarActiveId prefers draft row id in draft phase", () => {
    const view = {
      ...EMPTY_SESSION_VIEW,
      phase: "draft" as const,
      draftId: "sidebar-draft:1",
    };
    expect(sidebarActiveId(view)).toBe("sidebar-draft:1");
  });

  it("sessionViewShowsChat is true for loading and ready", () => {
    expect(sessionViewShowsChat({ ...EMPTY_SESSION_VIEW, phase: "loading" })).toBe(true);
    expect(sessionViewShowsChat({ ...EMPTY_SESSION_VIEW, phase: "ready", sessionRootRunId: "r1", runIds: ["r1"] })).toBe(
      true,
    );
    expect(isSessionDraft({ ...EMPTY_SESSION_VIEW, phase: "draft", draftId: "sidebar-draft:1" })).toBe(true);
  });

  it("sessionViewMatchesConversation rejects a ready view whose timeline lacks the root turn", () => {
    expect(
      sessionViewMatchesConversation(
        { ...EMPTY_SESSION_VIEW, phase: "ready", sessionRootRunId: "root-1", runIds: ["turn-2"] },
        timeline(meta("turn-2", "root-1")),
      ),
    ).toBe(false);
  });

  it("sessionViewMatchesConversation accepts a ready view carrying the root turn", () => {
    expect(
      sessionViewMatchesConversation(
        { ...EMPTY_SESSION_VIEW, phase: "ready", sessionRootRunId: "root-1", runIds: ["root-1", "turn-2"] },
        timeline(meta("root-1"), meta("turn-2", "root-1")),
      ),
    ).toBe(true);
  });

  it("sessionViewMatchesConversation requires a draft view to carry no turns", () => {
    expect(sessionViewMatchesConversation({ ...EMPTY_SESSION_VIEW, phase: "draft" }, EMPTY)).toBe(true);
    expect(
      sessionViewMatchesConversation({ ...EMPTY_SESSION_VIEW, phase: "draft" }, timeline(meta("root-1"))),
    ).toBe(false);
  });

  it("readyFrame downgrades to loading when the root turn is absent", () => {
    const frame = readyFrame("root-1", timeline(meta("turn-2", "root-1")), {
      origin: "daemon",
      parentRunId: null,
    });
    expect(frame.phase).toBe("loading");
  });

  it("readyFrame stays ready when the root turn is present", () => {
    const frame = readyFrame("root-1", timeline(meta("root-1")), { origin: "daemon", parentRunId: null });
    expect(frame.phase).toBe("ready");
  });

  it("a cache paint is only ever expressible as a loading frame", () => {
    const frame = loadingFrame("root-1", {
      conversation: timeline(meta("root-1")),
      origin: "cache",
      parentRunId: null,
    });
    expect(frame.phase).toBe("loading");
    expect(frame.origin).toBe("cache");
  });

  it("draft frames carry no timeline rows", () => {
    expect(draftFrame("sidebar-draft:1").conversation.runs).toEqual([]);
  });
});

describe("sessionPane", () => {
  it("shows the home composer for a draft, whatever the sidebar remembers", () => {
    // The old renderer cross-checked this against the remembered session root and treated the
    // pair as a host disagreement, which left the spinner up for good.
    expect(sessionPane(draftFrame("sidebar-draft:1"), false)).toBe("home");
  });

  it("shows the spinner only while a load has nothing to display", () => {
    expect(sessionPane(loadingFrame("root-1", { origin: "daemon", parentRunId: null }), false)).toBe("loading");
  });

  it("shows the timeline as soon as a load carries rows", () => {
    const frame = loadingFrame("root-1", {
      conversation: timeline(meta("root-1")),
      origin: "cache",
      parentRunId: null,
    });
    expect(sessionPane(frame, true)).toBe("chat");
  });

  it("shows the timeline for a ready frame", () => {
    const frame = readyFrame("root-1", timeline(meta("root-1")), { origin: "daemon", parentRunId: null });
    expect(sessionPane(frame, true)).toBe("chat");
  });

  it("offers recovery for a failed load even though rows may still be on screen", () => {
    expect(sessionPane(errorFrame("root-1", "daemon unreachable"), true)).toBe("error");
  });
});
