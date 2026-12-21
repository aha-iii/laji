import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  patchSharedSettings,
  parseSharedSettings,
  parseSharedSettingsValues,
  readSharedSettings,
  sharedSettingsDocumentKey,
  sharedSettingsPath,
  writeSharedSettings,
} from "../src/shared/shared-settings";

describe("shared-settings", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-shared-settings-"));
  const env = { LAJI_DATA_DIR: dir };

  afterEach(() => {
    for (const name of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  });

  it("lives next to config.toml in the shared data root", () => {
    expect(sharedSettingsPath(env)).toBe(path.join(dir, "laji-settings.json"));
  });

  it("preserves desktop budgets and the explicit calibration switch across hosts", () => {
    const desktop = { computerUseMaxRounds: 19, computerUseTimeoutSecs: 240, computerUseCalibrate: true };
    patchSharedSettings(desktop, "desktop", env);
    patchSharedSettings({ telemetry: false }, "vscode", env);
    expect(readSharedSettings(env)?.values).toMatchObject(desktop);
    expect(parseSharedSettingsValues({ computerUseCalibrate: "true" })).toEqual({});
  });

  it("round-trips every shared field", () => {
    const written = writeSharedSettings(
      {
        version: 1,
        rev: 3,
        updatedBy: "desktop",
        values: {
          locale: "en",
          telemetry: true,
          maxWallSeconds: 900,
          maxToolCalls: 120,
          maxOutputTokens: 64000,
          resumeRunsAfterReconnect: false,
          toolResultInlineMaxBytes: 16384,
          toolResultSpillPreviewBytes: 2048,
          readPageMaxChars: 0,
          memoryInductionEnabled: true,
          memoryInductionMinSessions: 12,
          memoryInductionIntervalHours: 6,
          monthlyBudgetEnabled: true,
          monthlyBudgetUsd: 80,
          composerHidden: { memory: true, sandbox: false, mode: true },
        },
      },
      env,
    );
    expect(readSharedSettings(env)).toEqual(written);
  });

  it("keeps omitted keys absent so the host value still applies", () => {
    const written = writeSharedSettings({ version: 1, rev: 1, updatedBy: "vscode", values: { telemetry: false } }, env);
    expect(written.values).toEqual({ telemetry: false });
    expect(readSharedSettings(env)?.values).toEqual({ telemetry: false });
  });

  it("drops mistyped or out-of-range values instead of defaulting them", () => {
    const parsed = parseSharedSettingsValues({
      locale: "fr",
      telemetry: 1,
      maxWallSeconds: 0,
      maxToolCalls: "many",
      readPageMaxChars: 0,
      monthlyBudgetUsd: -5,
      composerHidden: { memory: true, sandbox: "no", mode: false },
    });
    expect(parsed).toEqual({ readPageMaxChars: 0 });
  });

  it("treats malformed documents as no sync", () => {
    expect(parseSharedSettings("not json")).toBeNull();
    expect(parseSharedSettings('{"version":2,"rev":1,"values":{}}')).toBeNull();
    expect(parseSharedSettings("[]")).toBeNull();
    expect(readSharedSettings(env)).toBeNull();
  });

  it("patches only the keys the host sets", () => {
    patchSharedSettings({ maxToolCalls: 50, telemetry: true }, "desktop", env);
    const merged = patchSharedSettings({ monthlyBudgetUsd: 20 }, "vscode", env);
    expect(merged.values).toEqual({ maxToolCalls: 50, telemetry: true, monthlyBudgetUsd: 20 });
    expect(merged.rev).toBe(2);
    expect(merged.updatedBy).toBe("vscode");
  });

  it("does not bump rev when the merged values are unchanged", () => {
    const first = patchSharedSettings({ telemetry: true }, "desktop", env);
    const again = patchSharedSettings({ telemetry: true }, "vscode", env);
    expect(again.rev).toBe(first.rev);
    expect(again.updatedBy).toBe("desktop");
    expect(sharedSettingsDocumentKey(again)).toBe(sharedSettingsDocumentKey(first));
  });

  it("keeps the other host's keys when one host writes a single field", () => {
    patchSharedSettings({ locale: "en", monthlyBudgetUsd: 30 }, "desktop", env);
    const patched = patchSharedSettings({ locale: "zh-CN" }, "vscode", env);
    expect(patched.values).toEqual({ locale: "zh-CN", monthlyBudgetUsd: 30 });
  });
});
