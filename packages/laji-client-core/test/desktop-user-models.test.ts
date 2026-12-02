import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import {
  desktopUserModelsKey,
  desktopUserModelsPath,
  emptyDesktopUserModelsFile,
  parseDesktopUserModels,
  readDesktopUserModels,
  writeDesktopUserModels,
} from "../src/shared/desktop-user-models";

describe("desktop-user-models", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-user-models-"));
    env = { LAJI_DATA_DIR: dir };
  });

  it("lives under the shared data root", () => {
    expect(desktopUserModelsPath(env)).toBe(path.join(dir, "desktop-user-models.json"));
  });

  it("round-trips the picker fields and the disabled list", () => {
    const written = writeDesktopUserModels(
      {
        ...emptyDesktopUserModelsFile(),
        models: [
          {
            id: "custom-lucongming-ds",
            presetId: "custom",
            modelId: "lucongming-ds",
            baseUrl: "https://example.test/v1",
            enabled: true,
            label: "lucongming-ds",
            supportsReasoning: false,
          },
        ],
        disabledDaemonProfiles: ["deepseek"],
      },
      env,
    );
    expect(written.updatedAtMs).toBeGreaterThan(0);
    expect(readDesktopUserModels(env)).toEqual(written);
    expect(readDesktopUserModels(env).models[0]?.label).toBe("lucongming-ds");
  });

  it("drops rows without an id and unknown fields", () => {
    const parsed = parseDesktopUserModels(
      JSON.stringify({
        version: 1,
        models: [
          { modelId: "no-id", enabled: true },
          { id: "ok", presetId: "ollama", modelId: "qwen2.5-coder:7b", enabled: true, name: "extra", apiKey: "sk-secret" },
        ],
        disabledDaemonProfiles: ["a", 42, "  "],
      }),
    );
    expect(parsed.models).toEqual([
      { id: "ok", presetId: "ollama", modelId: "qwen2.5-coder:7b", baseUrl: "", enabled: true },
    ]);
    expect(parsed.disabledDaemonProfiles).toEqual(["a"]);
    expect(JSON.stringify(parsed)).not.toContain("sk-secret");
  });

  it("treats missing / malformed / wrong-version files as empty", () => {
    expect(readDesktopUserModels(env)).toEqual(emptyDesktopUserModelsFile());
    expect(parseDesktopUserModels("not json")).toEqual(emptyDesktopUserModelsFile());
    expect(parseDesktopUserModels('{"version":2,"models":[]}')).toEqual(emptyDesktopUserModelsFile());
  });

  it("changes the key only when the picker input changes", () => {
    const base = { ...emptyDesktopUserModelsFile(), models: [{ id: "a", presetId: "", modelId: "", baseUrl: "", enabled: true }] };
    expect(desktopUserModelsKey({ ...base, updatedAtMs: 1 })).toBe(desktopUserModelsKey({ ...base, updatedAtMs: 9 }));
    expect(desktopUserModelsKey({ ...base, disabledDaemonProfiles: ["x"] })).not.toBe(desktopUserModelsKey(base));
  });
});
