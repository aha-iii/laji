import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { withAutoModels } from "../src/shared/auto-models";
import { syncModelProfilesBlock } from "../src/shared/model-config-sync";
import { parseToml } from "../src/shared/toml";

describe("syncModelProfilesBlock", () => {
  it("keeps standalone Laji Code profiles and routing while adding the Agent's custom models", () => {
    const codeConfig = readFileSync(new URL("../build/clean/config.lajicode.toml", import.meta.url), "utf8");
    const manualProfile = `[[model.profiles]]\nname = "local-model"\nprovider = "openai_compatible"\nmodel_id = "existing-local"`;
    const current = `${codeConfig.trimEnd()}\n\n${manualProfile}\n`.replace(/\r?\n/g, "\r\n");
    const models = withAutoModels([
      { id: "local-model", presetId: "ollama", modelId: "another-local", baseUrl: "", enabled: true },
      { id: "agent-custom", presetId: "ollama", modelId: "my-model", baseUrl: "", enabled: true },
    ]);

    const result = syncModelProfilesBlock(current, models);
    const previous = parseToml(current.replace(/\r\n/g, "\n")).model as { profiles: unknown[] };
    expect(result.changed).toBe(true);
    expect(parseToml(result.text.replace(/\r\n/g, "\n")).model).toEqual({
      ...previous,
      profiles: [
        ...previous.profiles,
        { name: "agent-custom", provider: "openai_compatible", model_id: "my-model", api_key_required: false },
      ],
    });
    expect(syncModelProfilesBlock(result.text, models).changed).toBe(false);
  });

  it("inserts enabled models and routing", () => {
    const { text, changed } = syncModelProfilesBlock(null, [
      { id: "groq", presetId: "groq", modelId: "qwen/qwen3.6-27b", baseUrl: "https://api.groq.com/openai/v1", enabled: true },
    ]);
    expect(changed).toBe(true);
    expect(text).not.toContain("8787");
    expect(text).toContain("name = \"groq\"");
    expect(text).toContain('auto = "groq"');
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

  it("writes supports_vision for DeepSeek preset", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(text).toContain("supports_vision = true");
  });

  it("writes api_key when resolveApiKey returns a value", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ], { resolveApiKey: (id) => (id === "deepseek" ? "sk-test-key" : null) });
    expect(text).toContain('api_key = "sk-test-key"');
    expect(text).toContain('api_key_env = "NERVE_MODEL_DEEPSEEK"');
  });

  it("strips orphan END marker and duplicate routing left by a partial sync", () => {
    const block = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]).text;
    const corrupted = `[permissions]
mode = "auto"

${block.replace("# >>> laji-model-profiles (managed by Laji Desktop)\n\n", "")}

[[mcp.servers]]
name = "x"
transport = "http"
url = "https://example.com/mcp"

${block}`;
    const { text, changed } = syncModelProfilesBlock(corrupted, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(changed).toBe(true);
    expect(text.match(/\[model\.routing\.by_approval_mode\]/g)?.length).toBe(1);
    expect(text.match(/# >>> laji-model-profiles/g)?.length).toBe(1);
    expect(text).toContain("[[mcp.servers]]");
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

/**
 * `supports_reasoning` is what makes the daemon turn thinking on at the wire and what lets
 * the timeline tell a reasoning model from a plain one. Both directions matter: a legacy
 * non-thinking alias must not be declared capable, or the UI claims a channel that never
 * produces a Think row.
 */
describe("syncModelProfilesBlock — reasoning capability", () => {
  it("declares reasoning for DeepSeek V4 models", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(text).toContain("supports_reasoning = true");
  });

  it("keeps the legacy non-thinking alias off the reasoning path", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "deepseek", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(text).toContain('model_id = "deepseek-chat"');
    expect(text).not.toContain("supports_reasoning");
  });

  it("does not declare reasoning for providers that enable it per model", () => {
    const { text } = syncModelProfilesBlock(null, [
      { id: "groq", presetId: "groq", modelId: "qwen/qwen3.6-27b", baseUrl: "https://api.groq.com/openai/v1", enabled: true },
    ]);
    expect(text).not.toContain("supports_reasoning");
  });
});

/**
 * A routing name the daemon does not know is fatal at engine startup
 * (`[model.routing].by_approval_mode.ask references unknown profile "deepseek"`), while leaving
 * the section out simply falls back to `[model.routing].default`. So an empty model list must
 * produce no routing section at all — the wiped-then-rewritten block is how a user lost startup.
 */
describe("syncModelProfilesBlock — empty model list", () => {
  it("writes no profile and no routing section for []", () => {
    const { text } = syncModelProfilesBlock(null, []);
    expect(text).not.toContain("[[model.profiles]]");
    expect(text).not.toContain("[model.routing");
  });

  it("keeps other settings while dropping a routing section it can no longer fill", () => {
    const current = `[permissions]
mode = "auto"

${syncModelProfilesBlock(null, [
      { id: "opencode-deepseek-v4-1-flash", presetId: "opencode", modelId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1", enabled: true },
    ]).text}`;
    const { text } = syncModelProfilesBlock(current, []);
    expect(text).toContain('[permissions]\nmode = "auto"');
    expect(text).not.toContain("[[model.profiles]]");
    expect(text).not.toContain("[model.routing");
  });
});
