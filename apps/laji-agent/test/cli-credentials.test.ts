import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { cliCredentials, syncCliCredentials } from "../src/main/cli-credentials";
import { syncModelProfilesBlock } from "../src/shared/model-config-sync";
import { AUTO_MODELS } from "../src/shared/auto-models";
import { modelApiKeyEnv } from "../src/shared/user-models";

describe("standalone Laji credentials", () => {
  it("keeps identical models from different accounts distinct and excludes disabled entries", () => {
    const a = { id:"team", modelId:"same", presetId:"deepseek", baseUrl:"https://api.deepseek.com/v1", enabled:true, accountId:"provider-deepseek" };
    const b = { ...a, id:"other", accountId:"provider-deepseek-2" };
    const keys: Record<string,string> = { "provider-deepseek":"one", "provider-deepseek-2":"two", "provider-opencode":"never-use-for-auto" };
    const credentials = cliCredentials([a,b,{...a,id:"gone",enabled:false}], { modelApiKey: id => keys[id] ?? null },
      { [modelApiKeyEnv(AUTO_MODELS[0]!.id)]: "packaged-auto" });
    expect(credentials.map(r => [r.profile,r.secret])).toEqual([[AUTO_MODELS[0]!.id,"packaged-auto"],["team","one"],["other","two"]]);
    delete keys["provider-deepseek"];
    expect(cliCredentials([a,b], { modelApiKey: id => keys[id] ?? null }, {}).map(r => r.profile)).toEqual(["other"]);
  });

  it("removes legacy plaintext on resync without changing manual profiles", () => {
    const before = '# manual\n# >>> laji-model-profiles (managed by Laji Desktop)\napi_key = "old"\n# <<< laji-model-profiles';
    const result = syncModelProfilesBlock(before, AUTO_MODELS);
    expect(result.text).toContain("# manual");
    expect(result.text).toContain("api_key_env");
    expect(result.text).not.toContain("old");
  });

  it("withdraws stale grants on a failed sync and preserves independent CLI logins", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-credentials-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true }));
    const snapshot = path.join(dir, "cli-models.v1.enc");
    const login = path.join(dir, "cli-login-existing.enc");
    fs.writeFileSync(snapshot, "test snapshot");
    fs.writeFileSync(login, "test login");
    expect(syncCliCredentials(dir, path.join(dir, "config.toml"), [])).toBe(false);
    expect(fs.existsSync(snapshot)).toBe(false);
    expect(fs.readFileSync(login, "utf8")).toBe("test login");
  });
});
