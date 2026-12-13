import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  codeToolDefaultsPath,
  desktopToolDefaultsPath,
  emptyToolDefaultsFile,
  readToolDefaultsFile,
  writeToolDefaultsFile,
} from "@laji/client-core/shared/tool-defaults-bridge";

import {
  findDesktopSessionKey,
  normalizeWorkspacePath,
  publishCodeComposerState,
  publishCodeToolDefaults,
  readBridgedComposerState,
  readDesktopWorkspaceTools,
} from "../src/panel/desktopState";
import { emptyToolSelection, readToolSelectionStore } from "../src/panel/toolSelection";

describe("Agent → Code tool-pick bridge", () => {
  let dir: string;
  const previous = { cfg: process.env.LAJI_CONFIG_DIR, data: process.env.LAJI_DATA_DIR };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-code-tools-"));
    // `lajiDataRoot` prefers LAJI_CONFIG_DIR: a shell that sets it would send the default-env
    // helpers at the real `%LOCALAPPDATA%\laji` and this suite would clobber live picks.
    process.env.LAJI_CONFIG_DIR = dir;
    process.env.LAJI_DATA_DIR = dir;
  });

  afterEach(() => {
    for (const [key, value] of [
      ["LAJI_CONFIG_DIR", previous.cfg],
      ["LAJI_DATA_DIR", previous.data],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("publishes this window's composer state into the Code file the Agent reads", () => {
    publishCodeComposerState("D:\\Projects\\Demo", {
      mode: "plan",
      toolSurface: "auto",
      memoryPolicy: "off",
      modelId: "gpt-4o",
    });
    const doc = readToolDefaultsFile(codeToolDefaultsPath());
    expect(doc.byWorkspaceComposer["d:/projects/demo"]).toEqual({
      mode: "plan",
      toolSurface: "auto",
      memoryPolicy: "off",
      modelId: "gpt-4o",
      updatedAtMs: expect.any(Number) as number,
    });
    // 其他工作区不串台。
    expect(doc.byWorkspaceComposer["d:/projects/other"]).toBeUndefined();
  });

  it("reads the Agent's composer state for this workspace", () => {
    writeToolDefaultsFile(desktopToolDefaultsPath(), {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: {
        "d:/projects/demo": { mode: "readonly", toolSurface: "chat", sandboxScope: "read_only", updatedAtMs: 7 },
      },
    });
    expect(readBridgedComposerState("D:\\Projects\\Demo")?.mode).toBe("readonly");
    expect(readBridgedComposerState("D:\\Projects\\Demo")?.toolSurface).toBe("chat");
    expect(readBridgedComposerState("D:\\Projects\\Demo")?.sandboxScope).toBe("read_only");
    expect(readBridgedComposerState("D:\\Projects\\Other")).toBeNull();
  });

  it("keeps the composer section when tool picks are republished (and the reverse)", () => {
    publishCodeComposerState("D:\\Projects\\Demo", { mode: "plan" });
    publishCodeToolDefaults(
      readToolSelectionStore({
        workspace: { "d:/projects/demo": { skills: ["local"], connectors: [], experts: [] } },
        sessions: {},
      }),
    );
    const afterPicks = readToolDefaultsFile(codeToolDefaultsPath());
    expect(afterPicks.byWorkspaceComposer["d:/projects/demo"]?.mode).toBe("plan");
    expect(afterPicks.byWorkspace["d:/projects/demo"]?.skills).toEqual(["local"]);

    publishCodeComposerState("D:\\Projects\\Demo", { mode: "auto" });
    const afterState = readToolDefaultsFile(codeToolDefaultsPath());
    expect(afterState.byWorkspace["d:/projects/demo"]?.skills).toEqual(["local"]);
    expect(afterState.byWorkspaceComposer["d:/projects/demo"]?.mode).toBe("auto");
  });

  it("advances the composer stamp only when values change, including within one millisecond", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const workspace = "D:\\Projects\\ComposerStamp";
    const stamp = () => readToolDefaultsFile(codeToolDefaultsPath()).byWorkspaceComposer["d:/projects/composerstamp"]!.updatedAtMs;
    try {
      publishCodeComposerState(workspace, { mode: "ask" });
      const first = stamp();
      publishCodeComposerState(workspace, { mode: "ask" });
      expect(stamp()).toBe(first);
      publishCodeComposerState(workspace, { mode: "auto" });
      expect(stamp()).toBe(first + 1);
    } finally {
      clock.mockRestore();
    }
  });

  it("publishes the draft composer under the shared canonical key", () => {
    publishCodeToolDefaults(
      readToolSelectionStore({
        workspace: {},
        sessions: { "d:/projects/demo#__draft__": { skills: ["just-picked"], connectors: [], experts: [] } },
      }),
    );
    const doc = readToolDefaultsFile(codeToolDefaultsPath());
    expect(doc.bySession["d:/projects/demo"]).toEqual({
      __draft__: { skills: ["just-picked"], connectors: [], experts: [] },
    });
  });

  it("reads the picks the Agent published, regardless of workspace key casing", () => {
    writeToolDefaultsFile(desktopToolDefaultsPath(), {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "d:/projects/demo": { skills: ["review"], connectors: ["github"], experts: ["verifier"] } },
      bySession: { "d:/projects/demo": { "run-1": { skills: [], connectors: ["linear"], experts: [] } } },
    });
    const tools = readDesktopWorkspaceTools("D:\\Projects\\Demo");
    expect(tools?.defaultSkills).toEqual(["review"]);
    expect(tools?.defaultConnectors).toEqual(["github"]);
    expect(tools?.defaultExperts).toEqual(["verifier"]);
    expect(tools?.taskToolDefaults["run-1"]).toEqual({ skills: [], connectors: ["linear"], experts: [] });
  });

  it("returns null for a workspace the Agent has not published", () => {
    writeToolDefaultsFile(desktopToolDefaultsPath(), {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "d:/other": { skills: ["review"], connectors: [], experts: [] } },
    });
    expect(readDesktopWorkspaceTools("D:\\Projects\\Demo")).toBeNull();
  });

  it("publishes this window's picks back for the Agent to read", () => {
    publishCodeToolDefaults(
      readToolSelectionStore({
        workspace: { "d:/projects/demo": { skills: ["local"], connectors: [], experts: [] } },
        sessions: { "d:/projects/demo#run-1": { skills: [], connectors: ["linear"], experts: [] } },
      }),
    );
    const doc = readToolDefaultsFile(codeToolDefaultsPath());
    expect(doc.byWorkspace["d:/projects/demo"]).toEqual({ skills: ["local"], connectors: [], experts: [] });
    expect(doc.bySession["d:/projects/demo"]).toEqual({
      "run-1": { skills: [], connectors: ["linear"], experts: [] },
    });
  });
});

describe("desktopState path matching", () => {
  it("matches workspace paths case-insensitively with slash normalization", () => {
    const sessions = {
      "D:\\Projects\\dev-platform-examples": { defaultSkills: ["a"] },
    };
    expect(findDesktopSessionKey(sessions, "d:/projects/dev-platform-examples/")).toBe(
      "D:\\Projects\\dev-platform-examples",
    );
    expect(normalizeWorkspacePath("D:\\A\\B\\")).toBe("d:/a/b");
  });

  it("does not overwrite existing extension tool picks when merging", async () => {
    const { mergeDesktopToolStore } = await import("../src/panel/desktopState");
    const root = "D:\\Projects\\demo";
    const store = readToolSelectionStore({
      workspace: { "d:/projects/demo": { skills: ["local"], connectors: [], experts: ["code-reviewer"] } },
      sessions: {},
    });
    const merged = mergeDesktopToolStore(store, root);
    expect(merged).toBe(store);
    expect(merged.workspace["d:/projects/demo"]).toEqual({
      skills: ["local"],
      connectors: [],
      experts: ["code-reviewer"],
    });
    expect(merged.workspace["d:/projects/demo"] ?? emptyToolSelection()).not.toEqual(emptyToolSelection());
  });
});
