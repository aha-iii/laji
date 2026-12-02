import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

import { syncModelProfilesBlock } from "../src/shared/model-config-sync";
import { devLocalApiKeyCandidates, loadDevLocalApiKeys } from "../src/main/secrets";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(os.homedir(), "AppData", "Local", "laji", "config.toml");
const statePath = path.join(os.homedir(), "AppData", "Roaming", "Laji", "state.json");

describe("sync local model config to disk", () => {
  it("writes api_key + api_key_env into config.toml", () => {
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

    const devKeys = loadDevLocalApiKeys(devLocalApiKeyCandidates(appRoot, process.env));
    const resolveApiKey = (modelId: string) =>
      devKeys[`NERVE_MODEL_${modelId.toUpperCase().replace(/-/g, "_")}`]?.trim() ??
      devKeys[modelId]?.trim() ??
      null;

    const { text, changed } = syncModelProfilesBlock(current, models, { resolveApiKey });
    expect(text).toContain('name = "deepseek"');
    if (resolveApiKey("deepseek")) {
      expect(text).toContain("api_key = ");
      expect(text).toContain('api_key_env = "NERVE_MODEL_DEEPSEEK"');
    }

    if (changed) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, text, { mode: 0o600 });
      // eslint-disable-next-line no-console
      console.log(`updated ${configPath}`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`unchanged ${configPath}`);
    }
    // eslint-disable-next-line no-console
    console.log(`dev keys: ${Object.keys(devKeys).join(", ") || "(none)"}`);
  });
});
