import { describe, expect, it } from "vitest";

import { parseToml, TomlError } from "../src/shared/toml";
import { parsePluginManifest, tryParsePluginManifest } from "../src/shared/plugin-manifest";

describe("parseToml", () => {
  it("reads tables, array tables and dotted keys", () => {
    const doc = parseToml(`
[plugin]
id = "com.example.x"
name = "X"

[[contributions.skills]]
path = "skills/a/SKILL.md"

[[contributions.skills]]
path = "skills/b/SKILL.md"

[permissions]
network = ["a.com"]
    `);
    expect((doc.plugin as Record<string, unknown>).id).toBe("com.example.x");
    const skills = (doc.contributions as Record<string, unknown>).skills as Array<{ path: string }>;
    expect(skills.map((s) => s.path)).toEqual(["skills/a/SKILL.md", "skills/b/SKILL.md"]);
  });

  it("does not treat a commented-out header as a table", () => {
    // The regex parser did: a doc block quoting the format opened a real table.
    const doc = parseToml(`
# [[contributions.tools]]
# id = "ghost"
[plugin]
id = "a.b"
    `);
    const contributions = doc.contributions as Record<string, unknown> | undefined;
    expect(contributions?.tools).toBeUndefined();
  });

  it("keeps escaped quotes and newlines inside strings", () => {
    const doc = parseToml('a = "he said \\"hi\\"\\nnext"\nliteral = \'C:\\path\'\n');
    expect(doc.a).toBe('he said "hi"\nnext');
    expect(doc.literal).toBe("C:\\path");
  });

  it("reads multi-line arrays with trailing commas", () => {
    const doc = parseToml(`
args = [
  "--root",
  "/tmp/x",   # comment inside the array
]
    `);
    expect(doc.args).toEqual(["--root", "/tmp/x"]);
  });

  it("reads inline tables and booleans", () => {
    const doc = parseToml('env = { ELECTRON_RUN_AS_NODE = "1", DEBUG = true }\n');
    expect(doc.env).toEqual({ ELECTRON_RUN_AS_NODE: "1", DEBUG: true });
  });

  it("reports duplicate keys instead of silently keeping the last", () => {
    expect(() => parseToml('a = "1"\na = "2"\n')).toThrow(TomlError);
  });

  it("reports an unterminated string with a line number", () => {
    try {
      parseToml('[plugin]\nid = "oops\n');
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(TomlError);
      expect((e as TomlError).line).toBe(2);
    }
  });

  it("descends into the latest array-table element for sub-tables", () => {
    const doc = parseToml(`
[[a]]
id = "one"

[a.meta]
k = 1

[[a]]
id = "two"
    `);
    const list = doc.a as Array<Record<string, unknown>>;
    expect(list).toHaveLength(2);
    expect((list[0]!.meta as Record<string, unknown>).k).toBe(1);
    expect(list[1]!.id).toBe("two");
  });
});

describe("parsePluginManifest", () => {
  it("maps every contribution the Rust engine reads", () => {
    const m = parsePluginManifest(`
schema = 1

[plugin]
id = "hub.dsh.tools"
name = "Tool pack"
version = "1.2.3"
description = "bridged"

[permissions]
process = true
network = ["*"]
secrets = ["ANSPIRE_API_KEY"]

[[contributions.tools]]
id = "hello"
command = "node"
args = ["hi.js"]
kind = "read_only"
timeout_ms = 5000

[[contributions.mcp]]
name = "bridge"
transport = "stdio"
command = "\${node}"
args = ["\${bridge}", "--root", "\${plugin}"]
env = { ELECTRON_RUN_AS_NODE = "1" }

[[contributions.skills]]
path = "skills/a/SKILL.md"

[[contributions.intro]]
id = "clip"
title = "Intro"
    `);
    expect(m.schema).toBe(1);
    expect(m.permissions).toEqual({ process: true, network: ["*"], secrets: ["ANSPIRE_API_KEY"] });
    expect(m.contributions?.tools?.[0]).toMatchObject({ id: "hello", kind: "read_only", timeout_ms: 5000 });
    expect(m.contributions?.mcp?.[0]).toMatchObject({
      name: "bridge",
      transport: "stdio",
      command: "${node}",
      args: ["${bridge}", "--root", "${plugin}"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(m.contributions?.skills?.[0]).toEqual({ path: "skills/a/SKILL.md" });
    expect(m.contributions?.intro?.[0]).toEqual({ id: "clip", title: "Intro" });
  });

  it("rejects an id that is not reverse-DNS", () => {
    const bad = tryParsePluginManifest('[plugin]\nid = "plain"\nname = "x"\nversion = "1"\n');
    expect("error" in bad && bad.error).toContain("reverse-DNS");
  });

  it("keeps working without a [contributions] table", () => {
    const m = parsePluginManifest('[plugin]\nid = "a.b"\nname = "x"\nversion = "1"\n');
    expect(m.contributions).toBeUndefined();
  });
});
