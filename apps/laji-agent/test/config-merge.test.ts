import { describe, expect, it } from "vitest";

import { mergeBundledDaemonConfig } from "../src/main/config-merge";

/** Mirrors a dev-machine config.toml: the model block is an orphan managed fragment. */
const BUNDLED = `# laji-config-version = 1

[permissions]
mode = "auto"

[tools.web]
search_provider = "auto"
tavily_api_key = "tvly-dev-X"

[daemon]
audit_log = true

[[mcp.servers]]
name = "recloud-knowledge"
transport = "http"
url = "https://example.test/mcp"

[[model.profiles]]
name = "deepseek-deepseek-chat"
provider = "openai_compatible"
model_id = "deepseek-flash"
base_url = "https://api.deepseek.com/v1"
api_key = "sk-X"

[model.routing.by_approval_mode]
ask = "deepseek-deepseek-chat"

# <<< laji-model-profiles
`;

const USER = `# laji-config-version = 1

[permissions]
mode = "auto"

[tools.web]
search_provider = "duckduckgo"

[security]
protect_reads = true

[[mcp.servers]]
name = "mine"
command = "npx"
`;

describe("mergeBundledDaemonConfig", () => {
  it("keeps the user's own [tools.web] block instead of overwriting it", () => {
    const { text, applied, skipped } = mergeBundledDaemonConfig(USER, BUNDLED);
    expect(applied).toEqual([]);
    expect(skipped).toContain("[tools.web]");
    expect(text).toContain('search_provider = "duckduckgo"');
    expect(text).not.toContain('search_provider = "auto"');
    expect(text).not.toContain("tavily_api_key");
    // Position untouched: still before [security].
    expect(text.indexOf("[tools.web]")).toBeLessThan(text.indexOf("[security]"));
  });

  it("never touches permissions, security, or the user's own MCP servers", () => {
    const { text } = mergeBundledDaemonConfig(USER, BUNDLED);
    expect(text).toContain("[permissions]\nmode = \"auto\"");
    expect(text).toContain("[security]\nprotect_reads = true");
    expect(text).toContain('name = "mine"');
    expect(text).not.toContain("recloud-knowledge");
    expect(text).not.toContain("audit_log");
  });

  it("skips the model sections settings.json regenerates on every boot", () => {
    const { text, skipped } = mergeBundledDaemonConfig(USER, BUNDLED);
    expect(skipped).toEqual(["[tools.web]", "[[model.profiles]]", "[model.routing.by_approval_mode]"]);
    expect(text).not.toContain("[[model.profiles]]");
    expect(text).not.toContain("[model.routing");
    expect(text).not.toContain("sk-X");
  });

  it("skips them even when the bundle has no managed markers", () => {
    const bare = `[[model.profiles]]\nname = "x"\n\n[model.routing]\ndefault = "x"\n`;
    const { text, applied, skipped } = mergeBundledDaemonConfig(USER, bare);
    expect(skipped).toEqual(["[[model.profiles]]"]);
    expect(applied).toEqual(["[model.routing]"]);
    expect(text).toContain('[model.routing]\ndefault = "x"');
    expect(text).not.toContain('name = "x"');
  });

  it("appends mergeable sections the user lacks", () => {
    const { text, applied } = mergeBundledDaemonConfig("[permissions]\nmode = \"auto\"\n", BUNDLED);
    expect(applied).toEqual(["[tools.web]"]);
    expect(text).toContain("[tools.web]");
    expect(text).toContain('tavily_api_key = "tvly-dev-X"');
    expect(text.endsWith("\n")).toBe(true);
  });

  it("keeps local model settings and routing when the bundle defines its own", () => {
    const user = `[model]\nmax_output_tokens = 4096\n\n[model.routing]\ndefault = "local-model"\n`;
    const bundled = `[model]\nmax_output_tokens = 2048\n\n[model.routing]\ndefault = "bundled-model"\n`;
    expect(mergeBundledDaemonConfig(user, bundled).text).toBe(user);
  });

  it("keeps CRLF and is a no-op when the bundle carries nothing mergeable", () => {
    const crlf = USER.replace(/\n/g, "\r\n");
    const { text } = mergeBundledDaemonConfig(crlf, BUNDLED);
    expect(text).toContain("\r\n");
    expect(text).not.toContain("\n\n\n");

    const onlyOwned = `[permissions]\nmode = "auto"\n`;
    const noop = mergeBundledDaemonConfig(USER, onlyOwned);
    expect(noop.applied).toEqual([]);
    expect(noop.text).toBe(USER);
  });
});
