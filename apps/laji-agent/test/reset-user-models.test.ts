import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  MODEL_RESET_MARKER,
  resetUserModelsOnce,
  stripModelProfileSections,
  versionAtLeast,
} from "../src/main/reset-user-models";

const log = { debug() {}, info() {}, warn() {}, error() {} } as never;

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "laji-model-reset-"));
}

describe("versionAtLeast", () => {
  it("compares dotted versions numerically", () => {
    expect(versionAtLeast("2.0.2", "2.0.2")).toBe(true);
    expect(versionAtLeast("2.0.10", "2.0.2")).toBe(true);
    expect(versionAtLeast("2.1.0", "2.0.2")).toBe(true);
    expect(versionAtLeast("2.0.1", "2.0.2")).toBe(false);
    expect(versionAtLeast("1.99.0", "2.0.2")).toBe(false);
  });
});

describe("stripModelProfileSections", () => {
  it("drops profiles and routing but keeps unrelated sections", () => {
    const config = `[model]
max_output_tokens = 8192

[[model.profiles]]
name = "custom"
api_key = "sk-secret"

[model.routing.by_approval_mode]
auto = "custom"

[permissions]
mode = "auto"

[[mcp.servers]]
name = "x"
`;
    const { text, removed } = stripModelProfileSections(config);
    expect(removed).toBe(2);
    expect(text).not.toContain("sk-secret");
    expect(text).not.toContain("[[model.profiles]]");
    expect(text).not.toContain("[model.routing.by_approval_mode]");
    expect(text).toContain("max_output_tokens = 8192");
    expect(text).toContain('[permissions]\nmode = "auto"');
    expect(text).toContain('[[mcp.servers]]\nname = "x"');
  });

  it("leaves a config without model sections untouched", () => {
    const config = `[permissions]\nmode = "auto"\n`;
    expect(stripModelProfileSections(config)).toEqual({ text: config, removed: 0 });
  });
});

describe("resetUserModelsOnce", () => {
  const legacy = `[model]\nmax_output_tokens = 8192\n\n[[model.profiles]]\nname = "custom"\napi_key = "sk-old"\n`;

  it("is a no-op below 2.0.2", () => {
    const dir = workspace();
    const configFile = path.join(dir, "config.toml");
    fs.writeFileSync(configFile, legacy);
    expect(
      resetUserModelsOnce({ version: "2.0.1", userDataDir: dir, configFile, log }),
    ).toBe(false);
    expect(fs.readFileSync(configFile, "utf8")).toBe(legacy);
    expect(fs.existsSync(path.join(dir, MODEL_RESET_MARKER))).toBe(false);
  });

  it("clears model profiles once and backs the old file up", () => {
    const dir = workspace();
    const configFile = path.join(dir, "config.toml");
    fs.writeFileSync(configFile, legacy);

    expect(resetUserModelsOnce({ version: "2.0.2", userDataDir: dir, configFile, log })).toBe(true);
    const cleaned = fs.readFileSync(configFile, "utf8");
    expect(cleaned).not.toContain("[[model.profiles]]");
    expect(cleaned).not.toContain("sk-old");
    expect(cleaned).toContain("max_output_tokens = 8192");
    expect(fs.readFileSync(`${configFile}.bak`, "utf8")).toBe(legacy);
    expect(fs.existsSync(path.join(dir, MODEL_RESET_MARKER))).toBe(true);

    // Marker present → a second boot must not run again.
    fs.writeFileSync(configFile, legacy);
    expect(resetUserModelsOnce({ version: "2.1.0", userDataDir: dir, configFile, log })).toBe(false);
    expect(fs.readFileSync(configFile, "utf8")).toBe(legacy);
  });

  it("tolerates a missing config.toml", () => {
    const dir = workspace();
    expect(
      resetUserModelsOnce({
        version: "2.0.2",
        userDataDir: dir,
        configFile: path.join(dir, "config.toml"),
        log,
      }),
    ).toBe(true);
  });
});
