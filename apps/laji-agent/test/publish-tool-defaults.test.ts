import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  codeToolDefaultsPath,
  desktopToolDefaultsPath,
  emptyToolDefaultsFile,
  readToolDefaultsFile,
  writeToolDefaultsFile,
} from "@laji/client-core/shared/tool-defaults-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyCodeToolDefaults,
  composerStatesToApply,
  publishDesktopToolDefaults,
  sessionPatchFromComposerState,
  toolDefaultsFileFromStore,
  watchCodeToolDefaults,
  type ToolDefaultsStore,
} from "../src/main/publish-tool-defaults";
import type { WorkspaceSession } from "../src/shared/state";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

function session(patch: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    mode: null,
    toolSurface: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
    ...patch,
  };
}

class FakeStore implements ToolDefaultsStore {
  readonly recentWorkspaces: { path: string }[];
  private readonly sessions = new Map<string, WorkspaceSession>();

  constructor(paths: string[], sessions: Record<string, WorkspaceSession> = {}) {
    this.recentWorkspaces = paths.map((p) => ({ path: p }));
    for (const [k, v] of Object.entries(sessions)) this.sessions.set(k, v);
  }

  session(workspace: string): WorkspaceSession | null {
    return this.sessions.get(workspace) ?? null;
  }

  setSession(workspace: string, patch: Partial<WorkspaceSession>): void {
    this.sessions.set(workspace, { ...session(this.sessions.get(workspace) ?? {}), ...patch });
  }
}

describe("Agent → Code tool defaults", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-agent-tools-"));
    env = { LAJI_DATA_DIR: dir };
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("publishes workspace defaults and per-task picks", () => {
    const store = new FakeStore(["D:\\Projects\\Demo"], {
      "D:\\Projects\\Demo": session({
        defaultSkills: ["review"],
        defaultConnectors: ["github"],
        defaultExperts: ["verifier"],
        taskToolDefaults: { "run-1": { skills: [], connectors: ["linear"], experts: [] } },
      }),
    });
    const doc = publishDesktopToolDefaults(store, env);
    expect(doc.byWorkspace["d:/projects/demo"]).toEqual({
      skills: ["review"],
      connectors: ["github"],
      experts: ["verifier"],
    });
    expect(doc.bySession["d:/projects/demo"]).toEqual({
      "run-1": { skills: [], connectors: ["linear"], experts: [] },
    });
    expect(readToolDefaultsFile(desktopToolDefaultsPath(env))).toEqual(doc);
  });

  it("skips the write when nothing changed, so unrelated session edits are free", () => {
    const store = new FakeStore(["/w/one"], { "/w/one": session({ defaultSkills: ["a"] }) });
    publishDesktopToolDefaults(store, env);
    const first = fs.readFileSync(desktopToolDefaultsPath(env), "utf8");
    // `modelId` / `mode` / 沙箱 / 记忆档位 现在都会同步（见 composer state 用例），
    // 所以这里用真正无关的会话指针。
    store.setSession("/w/one", { parentRunId: "run-2" });
    publishDesktopToolDefaults(store, env);
    expect(fs.readFileSync(desktopToolDefaultsPath(env), "utf8")).toBe(first);
  });

  it("leaves workspaces the Agent does not know out of the file", () => {
    const store = new FakeStore(["/w/one"], {
      "/w/one": session({ defaultSkills: ["a"] }),
      "/w/code-only": session({ defaultSkills: ["b"] }),
    });
    expect(toolDefaultsFileFromStore(store).byWorkspace).toEqual({
      "/w/one": { skills: ["a"], connectors: [], experts: [] },
    });
  });

  it("adopts Code's picks only into empty slots", () => {
    const store = new FakeStore(["/w/one", "/w/two"], {
      "/w/one": session({ defaultSkills: ["mine"] }),
      "/w/two": session(),
    });
    const changed = applyCodeToolDefaults(
      store,
      {
        ...emptyToolDefaultsFile(),
        byWorkspace: {
          "/w/one": { skills: ["theirs"], connectors: [], experts: [] },
          "/w/two": { skills: ["theirs"], connectors: [], experts: [] },
        },
        bySession: { "/w/two": { "run-9": { skills: [], connectors: [], experts: ["verifier"] } } },
      },
      quiet,
    );
    expect(changed).toBe(true);
    expect(store.session("/w/one")?.defaultSkills).toEqual(["mine"]);
    expect(store.session("/w/two")?.defaultSkills).toEqual(["theirs"]);
    expect(store.session("/w/two")?.taskToolDefaults?.["run-9"]).toEqual({
      skills: [],
      connectors: [],
      experts: ["verifier"],
    });
  });

  it("publishes the local draft under the shared canonical key", () => {
    const store = new FakeStore(["/w/one"], {
      "/w/one": session({
        taskToolDefaults: {
          "sidebar-draft:1000": { skills: ["old-draft"], connectors: [], experts: [] },
          "sidebar-draft:2000": { skills: ["current-draft"], connectors: [], experts: [] },
          "run-3": { skills: ["task"], connectors: [], experts: [] },
        },
      }),
    });
    const doc = toolDefaultsFileFromStore(store);
    expect(Object.keys(doc.bySession["/w/one"]!).sort()).toEqual(["__draft__", "run-3"]);
    expect(doc.bySession["/w/one"]!["__draft__"]).toEqual({ skills: ["current-draft"], connectors: [], experts: [] });
  });

  it("writes Code's draft picks into the Agent's current draft slot", () => {
    const store = new FakeStore(["/w/one"], {
      "/w/one": session({
        taskToolDefaults: { "sidebar-draft:1000": { skills: [], connectors: [], experts: [] } },
      }),
    });
    const changed = applyCodeToolDefaults(
      store,
      {
        ...emptyToolDefaultsFile(),
        bySession: { "/w/one": { __draft__: { skills: ["from-code"], connectors: [], experts: [] } } },
      },
      quiet,
    );
    expect(changed).toBe(true);
    expect(store.session("/w/one")?.taskToolDefaults?.["sidebar-draft:1000"]).toEqual({
      skills: ["from-code"],
      connectors: [],
      experts: [],
    });
  });

  it("falls back to new-task defaults when there is no draft slot to write into", () => {
    const store = new FakeStore(["/w/one"], { "/w/one": session() });
    applyCodeToolDefaults(
      store,
      {
        ...emptyToolDefaultsFile(),
        bySession: { "/w/one": { __draft__: { skills: [], connectors: ["linear"], experts: [] } } },
      },
      quiet,
    );
    expect(store.session("/w/one")?.defaultConnectors).toEqual(["linear"]);
  });

  it("publishes the composer state and keeps its stamp while unrelated keys change", () => {
    const store = new FakeStore(["/w/one"], {
      "/w/one": session({
        mode: "plan",
        toolSurface: "auto",
        sandboxScope: "read_only",
        memoryPolicy: "off",
        modelId: "anthropic/claude",
      }),
    });
    const first = publishDesktopToolDefaults(store, env);
    const mine = first.byWorkspaceComposer["/w/one"]!;
    expect(mine.mode).toBe("plan");
    expect(mine.toolSurface).toBe("auto");
    expect(mine.sandboxScope).toBe("read_only");
    expect(mine.memoryPolicy).toBe("off");
    expect(mine.modelId).toBe("anthropic/claude");

    // 无关变更（当前会话指针）不应把输入框状态的时间戳刷新。
    store.setSession("/w/one", { parentRunId: "run-9" });
    const second = publishDesktopToolDefaults(store, env);
    expect(second.byWorkspaceComposer["/w/one"]!.updatedAtMs).toBe(mine.updatedAtMs);

    // 真的改了才推高。
    store.setSession("/w/one", { mode: "auto" });
    const third = publishDesktopToolDefaults(store, env);
    expect(third.byWorkspaceComposer["/w/one"]!.mode).toBe("auto");
    expect(third.byWorkspaceComposer["/w/one"]!.updatedAtMs).toBeGreaterThan(mine.updatedAtMs);
  });

  it("adopts a newer remote composer state and ignores an older one", () => {
    const store = new FakeStore(["/w/one"], { "/w/one": session({ mode: "ask" }) });
    publishDesktopToolDefaults(store, env);
    const ours = readToolDefaultsFile(desktopToolDefaultsPath(env)).byWorkspaceComposer["/w/one"]!;

    const stale = composerStatesToApply(store, {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: { "/w/one": { mode: "plan", updatedAtMs: ours.updatedAtMs } },
    });
    expect(stale).toEqual([]);

    const fresher = composerStatesToApply(store, {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: { "/w/one": { mode: "plan", updatedAtMs: ours.updatedAtMs + 1 } },
    });
    expect(fresher).toEqual([{ path: "/w/one", state: { mode: "plan", updatedAtMs: ours.updatedAtMs + 1 } }]);

    // 值本来就一样：不进应用列表。
    const same = composerStatesToApply(store, {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: { "/w/one": { mode: "ask", updatedAtMs: ours.updatedAtMs + 2 } },
    });
    expect(same).toEqual([]);
  });

  it("adopts the tool surface Code's new-session scenes publish", () => {
    const store = new FakeStore(["/w/one"], { "/w/one": session({ toolSurface: "chat" }) });
    publishDesktopToolDefaults(store, env);
    const ours = readToolDefaultsFile(desktopToolDefaultsPath(env)).byWorkspaceComposer["/w/one"]!;
    expect(ours.toolSurface).toBe("chat");

    // 只有工具面变了也要算「有差异」，否则面板里点「代码开发」不会传到 Agent 输入框。
    const remote = composerStatesToApply(store, {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: { "/w/one": { toolSurface: "code", updatedAtMs: ours.updatedAtMs + 1 } },
    });
    expect(remote).toEqual([{ path: "/w/one", state: { toolSurface: "code", updatedAtMs: ours.updatedAtMs + 1 } }]);
    expect(sessionPatchFromComposerState({ toolSurface: "code" })).toEqual({ toolSurface: "code" });
  });

  it("applies the file present at watch time", () => {
    writeToolDefaultsFile(codeToolDefaultsPath(env), {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "/w/one": { skills: ["from-code"], connectors: [], experts: [] } },
    });
    const store = new FakeStore(["/w/one"], { "/w/one": session() });
    const watch = watchCodeToolDefaults(store, quiet, env);
    expect(store.session("/w/one")?.defaultSkills).toEqual(["from-code"]);
    watch.dispose();
  });
});
