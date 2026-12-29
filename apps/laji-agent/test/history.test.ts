import { describe, expect, it, vi } from "vitest";

import type { DaemonClient } from "@laji/client-core/daemon/client";
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConnectionState } from "@laji/client-core/shared/model";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
import { DesktopSessionController } from "../src/main/session";
import type { SessionDaemon, SessionHost, SessionSettings } from "../src/main/session";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const CONNECTED: ConnectionState = { status: "connected", version: "0.1.0", socketPath: "unix:/tmp/s", detail: null };

function harness(listRuns: DaemonClient["listRuns"]) {
  const posted: HostToWebview[] = [];
  const client = { listRuns } as unknown as DaemonClient;
  const daemon: SessionDaemon = {
    connection: CONNECTED,
    ensureClient: async () => client,
    reconnect: async () => true,
    recoverConnection: async () => true,
    handleTransportFailure: async () => true,
    restart: async () => undefined,
  };
  const host: SessionHost = {
    post: (m) => posted.push(m),
    postTo: (_editorId, m) => posted.push(m),
    pushDesktop: () => undefined,
    desktopSettings: () => ({ ...DEFAULT_SETTINGS }),
    notify: () => undefined,
    confirm: async () => true,
    confirmApproval: async () => "allow",
    readWorkspaceFile: async () => null,
    searchWorkspaceFiles: async () => [],
    recordUsage: () => undefined,
  };
  const memory = { session: () => null, setSession: () => undefined };
  const settings: SessionSettings = {
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "", presets: [] },
    defaultMode: "ask",
    telemetry: false,
    locale: "zh-CN",
    maxToolCalls: 500,
    maxOutputTokens: 8192,
    maxWallSeconds: 600,
  };
  const controller = new DesktopSessionController(daemon, memory, host, quiet, settings);
  controller.setWorkspace("/w/one", "one");
  return { controller, posted };
}

describe("sendHistory", () => {
  it("filters runs to the current workspace and maps proto fields", async () => {
    const h = harness(
      vi.fn(async () => [
        {
          run_id: "run-a",
          user_prompt: "task in waf",
          status: "RUN_STATUS_FAILED",
          created_at_ms: 100,
          parent_run_id: "",
          workspace_root: "/w/one",
          approval_mode: "APPROVAL_MODE_ASK",
          model: { provider: "anthropic", model_id: "claude", base_url: "", profile: "" },
          kind: "RUN_KIND_AGENT",
        },
        {
          run_id: "run-b",
          user_prompt: "other workspace",
          status: "RUN_STATUS_COMPLETED",
          created_at_ms: 200,
          parent_run_id: "",
          workspace_root: "/w/two",
          approval_mode: "APPROVAL_MODE_ASK",
          model: { provider: "", model_id: "", base_url: "", profile: "" },
          kind: "RUN_KIND_AGENT",
        },
      ]) as unknown as DaemonClient["listRuns"],
    );

    await h.controller.sendHistory();
    const msg = h.posted.find((m): m is Extract<HostToWebview, { type: "history" }> => m.type === "history");
    expect(msg?.runs).toHaveLength(1);
    expect(msg?.runs[0]).toMatchObject({
      runId: "run-a",
      prompt: "task in waf",
      status: "failed",
      parentRunId: null,
      mode: "ask",
      modelId: "anthropic/claude",
    });
  });

  it("posts an empty list when ListRuns fails so the panel does not spin forever", async () => {
    const h = harness(vi.fn(async () => {
      throw new Error("daemon offline");
    }) as unknown as DaemonClient["listRuns"]);
    await h.controller.sendHistory();
    const msg = h.posted.find((m): m is Extract<HostToWebview, { type: "history" }> => m.type === "history");
    expect(msg?.runs).toEqual([]);
  });
});
