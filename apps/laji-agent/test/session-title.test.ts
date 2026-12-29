import { describe, expect, it, vi } from "vitest";
import { writeDesktopTaskTitle } from "@laji/client-core/shared/desktop-task-titles";
import { IpcHub, type IpcDeps } from "../src/main/ipc";
import { sessionTaskKey } from "../src/shared/run-list";
import type { WorkspaceSession } from "../src/shared/state";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp/laji-test-userdata" } }));
vi.mock("../src/main/desktop-permissions", () => ({}));
vi.mock("@laji/client-core/shared/desktop-task-titles", () => ({ writeDesktopTaskTitle: vi.fn() }));

describe("会话自动命名", () => {
  it("只更新原工作区并通知两个窗口，手动名称和已删除会话不受迟到的摘要影响", () => {
    const root = "/w/one";
    const session: WorkspaceSession = {
      mode: null, toolSurface: null, modelId: null, parentRunId: null, selectedSessionRootRunId: "other",
      taskTitles: { other: "手动名称" },
    };
    const store = {
      recentWorkspaces: [{ path: root }, { path: "/w/two" }],
      currentWorkspace: { path: "/w/two" },
      session: (path: string) => path === root ? session : null,
      setSession: vi.fn((_path: string, patch: Partial<WorkspaceSession>) => Object.assign(session, patch)),
      snapshot: { sessions: { [root]: session } },
      dismissedTaskKeys: [sessionTaskKey({ workspaceRoot: root, runId: "deleted" })],
    };
    const broadcastWorkspace = vi.fn();
    const hub = new IpcHub({
      store,
      appInfo: () => ({ userDataDir: "/tmp/laji-test-userdata" }),
      editorWindows: { broadcastWorkspace },
    } as unknown as IpcDeps);
    const push = vi.spyOn(hub, "pushDesktop").mockImplementation(() => {});
    hub.applySuggestedTitle(root, "other", "覆盖手动名称");
    hub.applySuggestedTitle(root, "deleted", "已删除");
    hub.applySuggestedTitle("/w/removed", "root", "已移除");
    hub.applySuggestedTitle(root, "new", " ");
    expect(store.setSession).not.toHaveBeenCalled();

    hub.applySuggestedTitle("/w/one/", "new", "修复登录");
    hub.applySuggestedTitle(root, "new", "重复结果");
    expect(store.setSession).toHaveBeenCalledTimes(1);
    expect(writeDesktopTaskTitle).toHaveBeenCalledWith(root, "new", "修复登录");
    expect(push).toHaveBeenCalledWith(expect.objectContaining({
      type: "workspace",
      state: expect.objectContaining({
        current: { path: "/w/two" },
        taskTitlesByPath: { [root]: { other: "手动名称", new: "修复登录" } },
      }),
    }));
    expect(broadcastWorkspace).toHaveBeenCalledTimes(1);
  });
});
