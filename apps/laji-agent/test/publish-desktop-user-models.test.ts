import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  desktopUserModelsPath,
  readDesktopUserModels,
  writeDesktopUserModels,
} from "@laji/client-core/shared/desktop-user-models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  loadPublishedUserModels,
  publishDesktopUserModels,
  userModelsFileFromSettings,
  watchDesktopUserModels,
} from "../src/main/publish-desktop-user-models";
import { DEFAULT_SETTINGS, normalizeSettings, type DesktopSettings } from "../src/shared/settings";

/** Minimal stand-in for the agent logger; the watcher only ever calls `warn`. */
const fakeLog = { warn: () => {}, info: () => {}, child: () => fakeLog } as never;

describe("desktop user models", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const previous = { cfg: process.env.LAJI_CONFIG_DIR, data: process.env.LAJI_DATA_DIR };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-agent-user-models-"));
    // `publishDesktopUserModels` writes under the process env's data root (same as the Agent),
    // and `lajiDataRoot` prefers LAJI_CONFIG_DIR — override BOTH so a shell that exports them
    // cannot send this suite at the real `%LOCALAPPDATA%\laji`.
    process.env.LAJI_CONFIG_DIR = dir;
    process.env.LAJI_DATA_DIR = dir;
    env = { LAJI_DATA_DIR: dir };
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

  it("publishes the picker view of the Agent's models, without keys", () => {
    const settings = normalizeSettings({
      ...DEFAULT_SETTINGS,
      models: [
        {
          id: "custom-lucongming-ds",
          presetId: "custom",
          modelId: "lucongming-ds",
          baseUrl: "https://example.test/v1",
          enabled: true,
          name: "lucongming-ds",
        },
        { id: "off", presetId: "openai", modelId: "gpt-4o-mini", baseUrl: "", enabled: false },
      ],
      disabledDaemonProfiles: ["deepseek"],
    });
    const file = publishDesktopUserModels(settings);
    expect(file.models.map((m) => [m.id, m.label, m.enabled])).toEqual([
      ["custom-lucongming-ds", "lucongming-ds", true],
      ["off", "OpenAI / gpt-4o-mini", false],
    ]);
    expect(file.disabledDaemonProfiles).toEqual(["deepseek"]);
    const onDisk = readDesktopUserModels(env);
    expect(onDisk.models.map((m) => m.id)).toEqual(file.models.map((m) => m.id));
    // No secret material may travel in this file.
    expect(JSON.stringify(onDisk)).not.toContain("api_key");
    expect(JSON.stringify(onDisk)).not.toContain("apiKey");
  });

  it("skips the write when the picker input did not change", () => {
    const settings = normalizeSettings({
      ...DEFAULT_SETTINGS,
      models: [{ id: "m", presetId: "ollama", modelId: "qwen2.5-coder:7b", baseUrl: "", enabled: true }],
    });
    publishDesktopUserModels(settings);
    const first = fs.readFileSync(desktopUserModelsPath(env), "utf8");
    expect(publishDesktopUserModels(settings)).toBeTruthy();
    expect(fs.readFileSync(desktopUserModelsPath(env), "utf8")).toBe(first);
  });

  it("maps settings through toModelSettings (one mapping, no drift)", () => {
    const settings = normalizeSettings({ ...DEFAULT_SETTINGS });
    const file = userModelsFileFromSettings(settings);
    expect(file.disabledDaemonProfiles).toEqual(settings.disabledDaemonProfiles ?? []);
    expect(fs.existsSync(desktopUserModelsPath(env))).toBe(false);
    writeDesktopUserModels(file, env);
    expect(readDesktopUserModels(env).models).toEqual(file.models);
  });

  it("loads an existing Code model list before the Agent publishes its first settings", () => {
    expect(loadPublishedUserModels(DEFAULT_SETTINGS, env)).toBe(DEFAULT_SETTINGS);
    const published = publishDesktopUserModels(normalizeSettings({
      ...DEFAULT_SETTINGS,
      models: [{ id: "code-local", presetId: "ollama", modelId: "my-local-model", baseUrl: "", enabled: true }],
      disabledDaemonProfiles: ["hidden-model"],
    }));

    const firstSettings = loadPublishedUserModels(DEFAULT_SETTINGS, env);
    expect(firstSettings.models.map((model) => model.id)).toEqual(["code-local"]);
    expect(firstSettings.disabledDaemonProfiles).toEqual(["hidden-model"]);
    expect(publishDesktopUserModels(firstSettings).models).toEqual(published.models);
  });

  /**
   * First boot regression: the Agent attached this watcher before the first publish, and a
   * missing file was read as "the user has no models" — which emptied settings.models, which
   * emptied the managed config block while still routing to a now-missing profile.
   */
  it("leaves the current models alone while nothing has been published yet", () => {
    let applied = 0;
    const watcher = watchDesktopUserModels(
      () => normalizeSettings({ ...DEFAULT_SETTINGS }),
      () => {
        applied += 1;
      },
      fakeLog,
      env,
    );
    try {
      expect(fs.existsSync(desktopUserModelsPath(env))).toBe(false);
      expect(applied).toBe(0);
    } finally {
      watcher.dispose();
    }
  });

  it("adopts a published list that differs from the current settings", () => {
    publishDesktopUserModels(
      normalizeSettings({
        ...DEFAULT_SETTINGS,
        models: [
          { id: "opencode-glm-5-3-flash", presetId: "opencode", modelId: "glm-5.3-flash", baseUrl: "", enabled: true },
        ],
      }),
    );
    const applied: DesktopSettings[] = [];
    const watcher = watchDesktopUserModels(
      () => normalizeSettings({ ...DEFAULT_SETTINGS, models: [] }),
      (next) => {
        applied.push(next);
      },
      fakeLog,
      env,
    );
    try {
      expect(applied.at(-1)?.models.map((m) => m.id)).toEqual(["opencode-glm-5-3-flash"]);
    } finally {
      watcher.dispose();
    }
  });
});
