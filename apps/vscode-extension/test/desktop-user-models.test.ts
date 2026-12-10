// 回归：Agent 发布的用户模型清单必须让 Code 的 composer picker 与 Agent 一致。
//
// 症状（用户报的）：同一个模型在 Agent 出现在「自定义模型」，在 Code 里没有 —— 因为两个宿主
// 都把 `mergeModelOptions(settings.model, catalog)` 喂给同一个 picker，而 Code 的
// `ModelSettings` 从不带 `userModels` / `disabledDaemonProfiles`（它们在 Agent 的 settings 里）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { mergeModelOptions } from "@laji/client-core/shared/models";
import type { DaemonModelCatalog } from "@laji/client-core/shared/protocol";
import {
  desktopUserModelsPath,
  readDesktopUserModels,
  writeDesktopUserModels,
} from "@laji/client-core/shared/desktop-user-models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CATALOG: DaemonModelCatalog = {
  defaultProfile: "",
  taskRouting: false,
  stageRouting: false,
  profiles: [
    { name: "lucongming-ds", provider: "openai_compatible", modelId: "lucongming-ds", supportsTools: true, supportsReasoning: false },
    { name: "hidden-by-user", provider: "openai_compatible", modelId: "hidden-by-user", supportsTools: true, supportsReasoning: false },
    { name: "deepseek", provider: "openai_compatible", modelId: "deepseek-flash", supportsTools: true, supportsReasoning: true },
  ],
};

describe("Code composer picker vs the Agent's published user models", () => {
  let dir: string;
  const previous = { cfg: process.env.LAJI_CONFIG_DIR, data: process.env.LAJI_DATA_DIR };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-user-models-"));
    // Override BOTH roots: `lajiDataRoot` prefers LAJI_CONFIG_DIR, and a shell that exports it
    // would otherwise point these default-env calls at the real `%LOCALAPPDATA%\laji`.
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

  it("lists the user's own model under 自定义模型 with the Agent's label", () => {
    writeDesktopUserModels({
      version: 1,
      updatedAtMs: 0,
      models: [{ id: "custom-lucongming-ds", presetId: "custom", modelId: "lucongming-ds", baseUrl: "https://x/v1", enabled: true, label: "lucongming-ds" }],
      disabledDaemonProfiles: [],
    });
    const published = readDesktopUserModels();
    const { options } = mergeModelOptions(
      { provider: "", modelId: "", baseUrl: "", presets: [], userModels: published.models },
      CATALOG,
    );
    const custom = options.filter((o) => o.pickerSource === "custom");
    expect(custom.map((o) => o.label)).toEqual(["lucongming-ds"]);
    // 同一份 catalog 里那个 profile 不能再作为内置行重复出现。
    expect(options.filter((o) => o.id === "profile:custom-lucongming-ds")).toHaveLength(1);
  });

  it("drops the daemon profiles the Agent disabled", () => {
    writeDesktopUserModels({
      version: 1,
      updatedAtMs: 0,
      models: [],
      disabledDaemonProfiles: ["hidden-by-user"],
    });
    const published = readDesktopUserModels();
    const { options } = mergeModelOptions(
      { provider: "", modelId: "", baseUrl: "", presets: [], disabledDaemonProfiles: published.disabledDaemonProfiles },
      CATALOG,
    );
    expect(options.some((o) => o.id === "profile:hidden-by-user")).toBe(false);
    expect(options.some((o) => o.id === "profile:deepseek")).toBe(true);
  });

  it("is empty (and harmless) before the Agent has published anything", () => {
    expect(readDesktopUserModels().models).toEqual([]);
    expect(fs.existsSync(desktopUserModelsPath())).toBe(false);
  });
});
