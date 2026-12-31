// Only the Laji sidecar distributed with this app receives decrypted values.
// Never use PATH, a configured daemon or a user-supplied command here.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { AUTO_MODEL_IDS, withAutoModels } from "../shared/auto-models";
import { providerPreset } from "../shared/providers";
import { entryAccountId, modelApiKeyEnv, wireProviderForEntry, type UserModelEntry } from "../shared/user-models";
import type { SecretStore } from "./secrets";

export function cliCredentials(
  models: readonly UserModelEntry[],
  secrets: Pick<SecretStore, "modelApiKey">,
  bundled: Readonly<Record<string, string>>,
) {
  return withAutoModels(models).flatMap((m) => {
    if (!m.enabled || !providerPreset(m.presetId).requiresApiKey) return [];
    const env = modelApiKeyEnv(m.id);
    // Never promote arbitrary environment variables or another provider account.
    const key = secrets.modelApiKey(m.id)?.trim() ||
      (AUTO_MODEL_IDS.has(m.id) ? bundled[env]?.trim() : secrets.modelApiKey(entryAccountId(m))?.trim());
    if (!key) return [];
    return [{
      profile: m.id, provider: wireProviderForEntry(m), model_id: m.modelId.trim(),
      base_url: m.baseUrl.trim(), api_key_env: env, secret: key,
    }];
  });
}

export function syncCliCredentials(
  resources: string,
  config: string,
  records: ReturnType<typeof cliCredentials>,
): boolean {
  const dir = path.dirname(config);
  const binary = path.join(resources, "bin", process.platform === "win32" ? "laji.exe" : "laji");
  const input = Buffer.from(JSON.stringify(records));
  try {
    if (path.isAbsolute(binary) && fs.lstatSync(binary).isFile() && path.isAbsolute(dir)) {
      const result = spawnSync(binary, ["sync-desktop-keys"], {
        input, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 10000,
        env: { ...process.env, LAJI_CONFIG_DIR: dir },
      });
      if (result.status === 0) return true;
    }
  } catch {
    // No exception text: it may contain process input.
  } finally {
    input.fill(0);
  }
  // A failed rotation or removal must not leave old desktop grants active.
  // Standalone CLI authorizations are owned by "laji login" and stay untouched.
  try {
    if (path.isAbsolute(dir) && fs.lstatSync(dir).isDirectory()) fs.unlinkSync(path.join(dir, "cli-models.v1.enc"));
  } catch { /* no previous snapshot, or unavailable storage */ }
  return false;
}
