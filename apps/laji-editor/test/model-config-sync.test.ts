import { describe, expect, it } from "vitest";

import { syncModelProfilesBlock } from "../src/shared/model-config-sync";
import { COMPOSER_PROFILE_NAME } from "../src/shared/user-models";

describe("syncModelProfilesBlock", () => {
  it("inserts composer profile and routing for enabled models", () => {
    const { text, changed } = syncModelProfilesBlock(null, [
      { id: "groq", presetId: "groq", modelId: "qwen/qwen3.6-27b", baseUrl: "https://api.groq.com/openai/v1", enabled: true },
    ]);
    expect(changed).toBe(true);
    expect(text).toContain(COMPOSER_PROFILE_NAME);
    expect(text).toContain("8787");
    expect(text).toContain('api_key = "laji-local"');
    expect(text).toContain("name = \"groq\"");
    expect(text).toContain('auto = "groq"');
  });

  it("writes no routing section when no model is enabled", () => {
    const { text } = syncModelProfilesBlock(null, []);
    expect(text).toContain(COMPOSER_PROFILE_NAME);
    expect(text).not.toContain("[model.routing");
    expect(text).not.toContain('ask = "deepseek"');
  });

  it("replaces an existing managed block", () => {
    const initial = `# before\n${syncModelProfilesBlock(null, []).text}\n# after`;
    const { text, changed } = syncModelProfilesBlock(initial, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(changed).toBe(true);
    expect(text).toContain("# before");
    expect(text).toContain("# after");
    expect(text).toContain("name = \"deepseek\"");
  });

  it("recovers when managed block END marker is missing", () => {
    const block = syncModelProfilesBlock(null, []).text;
    const corrupted = `# mcp\n[[mcp.servers]]\nname = "x"\n\n${block.replace(/\n# <<< laji-model-profiles\n?$/, "\n")}`;
    const { text, changed } = syncModelProfilesBlock(corrupted, []);
    expect(changed).toBe(true);
    expect(text.match(/# >>> laji-model-profiles/g)?.length).toBe(1);
    expect(text).toContain("# <<< laji-model-profiles");
    expect(text).toContain("[[mcp.servers]]");
  });

  it("omits api_key_env for local Ollama and sets api_key_required false", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "ollama", presetId: "ollama", modelId: "qwen2.5-coder:7b", baseUrl: "http://127.0.0.1:11434/v1", enabled: true },
    ]);
    expect(text).toContain('name = "ollama"');
    expect(text).toContain("api_key_required = false");
    expect(text).not.toContain("NERVE_MODEL_OLLAMA");
  });

  it("writes api_key when resolveApiKey returns a value", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ], { resolveApiKey: (id) => (id === "deepseek" ? "sk-test-key" : null) });
    expect(text).toContain('api_key = "sk-test-key"');
    expect(text).toContain('api_key_env = "NERVE_MODEL_DEEPSEEK"');
  });

  it("detects managed block drift when legacy profile omits api_key_env", () => {
    const legacy = `# >>> laji-model-profiles (managed by Laji Desktop)

[[model.profiles]]
name = "composer"
provider = "openai_compatible"
model_id = "composer-2.5"
base_url = "http://127.0.0.1:8787/v1"
api_key_required = false

[[model.profiles]]
name = "deepseek"
provider = "openai_compatible"
model_id = "deepseek-chat"
base_url = "https://api.deepseek.com/v1"

[model.routing.by_approval_mode]
ask = "deepseek"
auto = "deepseek"
read_only = "deepseek"
plan = "deepseek"
debug = "deepseek"

# <<< laji-model-profiles`;
    const { changed } = syncModelProfilesBlock(legacy, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ], { resolveApiKey: () => "sk-test-key" });
    expect(changed).toBe(true);
  });
});
