import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, onTestFinished } from "vitest";

import { syncModelProfilesBlock } from "../src/shared/model-config-sync";

describe("sync local model config to disk", () => {
  it("writes only api_key_env into config.toml", () => {
    // Only the explicit maintenance command may touch a user's settings.
    const local = process.env.npm_lifecycle_event === "sync:local-config";
    const home = local ? os.homedir() : fs.mkdtempSync(path.join(os.tmpdir(), "laji-sync-test-"));
    if (!local) onTestFinished(() => fs.rmSync(home, { recursive: true }));
    const configPath = path.join(home, "AppData", "Local", "laji", "config.toml");
    const statePath = path.join(home, "AppData", "Roaming", "Laji", "state.json");
    let current: string | null;
    try {
      current = fs.readFileSync(configPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") current = null;
      else throw e;
    }

    let models = [
      {
        id: "deepseek",
        presetId: "deepseek",
        modelId: "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
        enabled: true,
      },
    ];
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        settings?: { models?: typeof models };
      };
      if (Array.isArray(state.settings?.models)) models = state.settings.models;
    } catch {
      /* default */
    }

    const { text, changed } = syncModelProfilesBlock(current, models);

    if (changed) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, text, { mode: 0o600 });
      // eslint-disable-next-line no-console
      console.log(`updated ${configPath}`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`unchanged ${configPath}`);
    }
    if (!local) {
      const saved = fs.readFileSync(configPath, "utf8");
      expect(saved).toContain("api_key_env");
      expect(saved).not.toMatch(/^api_key\s*=/m);
    }
  });
});
