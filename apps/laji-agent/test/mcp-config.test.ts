import { describe, expect, it } from "vitest";

import {
  defaultMcpServerForm,
  findMcpServerBlocks,
  listMcpServerNames,
  parseMcpServerBlockLines,
  parseMcpServerFromConfig,
  removeMcpServer,
  renderMcpServerToml,
  upsertMcpServer,
  validateMcpServerForm,
} from "../src/shared/mcp-config";
import type { McpServerForm } from "../src/shared/mcp-config";

const FORM: McpServerForm = {
  name: "github",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-github"],
  env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
  kind: "execute",
  trust_annotations: false,
  timeout_ms: 0,
  transport: "stdio",
  url: "",
  headers: {},
  disabled_tools: [],
};

const CONFIG = [
  "# daemon config",
  "[model]",
  'provider = "anthropic"',
  "",
  "[[mcp.servers]]",
  'name = "fs"',
  'command = "mcp-fs"',
  'kind = "read_only"',
  "",
  "[context]",
  "total_tokens = 32000",
  "",
].join("\n");

describe("renderMcpServerToml", () => {
  it("writes only non-default fields and escapes strings", () => {
    expect(renderMcpServerToml(FORM)).toBe(['[[mcp.servers]]', 'name = "github"', 'command = "npx"', 'args = ["-y", "@modelcontextprotocol/server-github"]', 'env = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }', ""].join("\n"));
    const quoted = renderMcpServerToml({ ...FORM, name: "q", args: ['say "hi"\\'], env: {}, kind: "write", trust_annotations: true, timeout_ms: 5000 });
    expect(quoted).toContain('args = ["say \\"hi\\"\\\\"]');
    expect(quoted).toContain('kind = "write"');
    expect(quoted).toContain("trust_annotations = true");
    expect(quoted).toContain("timeout_ms = 5000");
  });

  it("renders http transport with a url instead of a command", () => {
    const text = renderMcpServerToml({ ...FORM, transport: "http", url: "http://127.0.0.1:8080/mcp", command: "" });
    expect(text).toContain('transport = "http"');
    expect(text).toContain('url = "http://127.0.0.1:8080/mcp"');
    expect(text).not.toContain("command");
  });
});

describe("validateMcpServerForm", () => {
  it("mirrors the daemon's rules", () => {
    expect(validateMcpServerForm(FORM)).toBeNull();
    expect(validateMcpServerForm({ ...FORM, name: "bad name" })).toBe("name");
    expect(validateMcpServerForm({ ...FORM, command: "  " })).toBe("command");
    expect(validateMcpServerForm({ ...FORM, transport: "http", url: "ftp://x" })).toBe("url");
    expect(validateMcpServerForm({ ...FORM, transport: "http", url: "http://127.0.0.1:6667/mcp" })).toBe("url");
    expect(validateMcpServerForm({ ...FORM, transport: "http", url: "http://127.0.0.1:8080/mcp" })).toBeNull();
    expect(validateMcpServerForm({ ...FORM, timeout_ms: -1 })).toBe("timeout_ms");
    expect(validateMcpServerForm({ ...FORM, env: { "1bad": "x" } })).toBe("env");
  });
});

describe("upsertMcpServer", () => {
  it("finds existing blocks with their names", () => {
    expect(listMcpServerNames(CONFIG)).toEqual(["fs"]);
    const blocks = findMcpServerBlocks(CONFIG);
    expect(blocks).toEqual([{ start: 4, end: 9, name: "fs" }]);
  });

  it("appends a new block after the last line, keeping the rest byte-identical", () => {
    const { text, replaced } = upsertMcpServer(CONFIG, FORM);
    expect(replaced).toBe(false);
    expect(text.startsWith(CONFIG)).toBe(true);
    expect(text.endsWith(renderMcpServerToml(FORM))).toBe(true);
    expect(listMcpServerNames(text)).toEqual(["fs", "github"]);
  });

  it("replaces a block with the same name in place", () => {
    const { text, replaced } = upsertMcpServer(CONFIG, { ...FORM, name: "fs", command: "mcp-fs2", args: [], env: {} });
    expect(replaced).toBe(true);
    expect(text).toContain('command = "mcp-fs2"');
    expect(text).not.toContain('command = "mcp-fs"\n');
    // Sections around the block are untouched.
    expect(text).toContain('[model]\nprovider = "anthropic"\n');
    expect(text).toContain("[context]\ntotal_tokens = 32000");
    expect(listMcpServerNames(text)).toEqual(["fs"]);
  });

  it("creates the file content from nothing and keeps CRLF files CRLF", () => {
    expect(upsertMcpServer("", FORM).text).toBe(renderMcpServerToml(FORM));
    const crlf = CONFIG.replace(/\n/g, "\r\n");
    const out = upsertMcpServer(crlf, FORM).text;
    expect(out.includes("\r\n")).toBe(true);
    expect(out.split("\r\n").length).toBe(out.split("\n").length);
  });

  it("removes a block by name", () => {
    const { text, removed } = removeMcpServer(CONFIG, "fs");
    expect(removed).toBe(true);
    expect(listMcpServerNames(text)).toEqual([]);
    expect(text).toContain("[context]");
    expect(removeMcpServer(CONFIG, "nope").removed).toBe(false);
  });
});

describe("parseMcpServerFromConfig", () => {
  it("round-trips a stdio block", () => {
    const { text } = upsertMcpServer(CONFIG, FORM);
    const parsed = parseMcpServerFromConfig(text, "github");
    expect(parsed).toEqual(FORM);
  });

  it("parses defaults omitted in the file", () => {
    const parsed = parseMcpServerFromConfig(CONFIG, "fs");
    expect(parsed).toEqual({
      ...defaultMcpServerForm("fs"),
      command: "mcp-fs",
      kind: "read_only",
    });
  });

  it("parses http transport and optional fields", () => {
    const httpBlock = [
      "[[mcp.servers]]",
      'name = "remote"',
      'transport = "http"',
      'url = "http://127.0.0.1:8080/mcp"',
      "trust_annotations = true",
      "timeout_ms = 5000",
      "",
    ].join("\n");
    const parsed = parseMcpServerBlockLines(httpBlock.split("\n").slice(1));
    expect(parsed).toEqual({
      ...defaultMcpServerForm("remote"),
      transport: "http",
      url: "http://127.0.0.1:8080/mcp",
      trust_annotations: true,
      timeout_ms: 5000,
    });
  });
});
