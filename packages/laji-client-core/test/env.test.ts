import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { envKeyOf, envValueOf, mergeSpawnEnv, prependPathValue } from "../src/daemon/env";

// Windows-style separator used explicitly so the "case-variant PATH" semantics
// are exercised on every platform.
const SEP = ";";

describe("envKeyOf / envValueOf", () => {
  it("matches the inherited spelling case-insensitively", () => {
    const env = { Path: "C:\\Windows", HOME: "/root" };
    expect(envKeyOf(env, "PATH")).toBe("Path");
    expect(envKeyOf(env, "path")).toBe("Path");
    expect(envKeyOf(env, "MISSING")).toBeUndefined();
    expect(envValueOf(env, "PATH")).toBe("C:\\Windows");
    expect(envValueOf(env, "path")).toBe("C:\\Windows");
  });
});

describe("prependPathValue", () => {
  it("prefixes onto the existing entries", () => {
    expect(prependPathValue(`C:\\a${SEP}C:\\b`, "C:\\bin", SEP)).toBe(`C:\\bin${SEP}C:\\a${SEP}C:\\b`);
  });

  it("creates the value when the inherited path is empty or blank", () => {
    expect(prependPathValue("", "C:\\bin", SEP)).toBe("C:\\bin");
    expect(prependPathValue("   ", "C:\\bin", SEP)).toBe("C:\\bin");
  });

  it("does not duplicate an entry that is already present", () => {
    expect(prependPathValue(`C:\\bin${SEP}C:\\a`, "C:\\bin", SEP)).toBe(`C:\\bin${SEP}C:\\a`);
  });

  it("ignores a blank directory", () => {
    expect(prependPathValue("C:\\a", "  ", SEP)).toBe("C:\\a");
  });
});

describe("mergeSpawnEnv", () => {
  it("collapses case-variant duplicates so exactly one PATH reaches the child", () => {
    const merged = mergeSpawnEnv(
      { Path: `C:\\Windows${SEP}C:\\tools`, HOME: "x" },
      { PATH: `C:\\sidecar${SEP}C:\\Windows${SEP}C:\\tools` },
    );
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === "path")).toEqual(["PATH"]);
    expect(merged.PATH).toBe(`C:\\sidecar${SEP}C:\\Windows${SEP}C:\\tools`);
    expect(merged.Path).toBeUndefined();
    expect(merged.HOME).toBe("x");
  });

  it("keeps the inherited spelling when the override uses it as well", () => {
    const merged = mergeSpawnEnv({ Path: "C:\\a" }, { Path: `C:\\bin${SEP}C:\\a` });
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === "path")).toEqual(["Path"]);
    expect(merged.Path).toBe(`C:\\bin${SEP}C:\\a`);
  });

  it("collapses duplicates already present in the base environment", () => {
    const merged = mergeSpawnEnv({ Path: "C:\\old", PATH: "C:\\new", HOME: "x" });
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === "path")).toEqual(["Path"]);
    // First spelling wins, last value wins — same outcome as the OS applying the block.
    expect(merged.Path).toBe("C:\\new");
    expect(merged.HOME).toBe("x");
  });

  it("yields one variable when both base and override vary in case", () => {
    const merged = mergeSpawnEnv({ Path: "C:\\a", PATH: "C:\\b" }, { PATH: `C:\\probe${SEP}C:\\b` });
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === "path")).toEqual(["PATH"]);
    expect(merged.PATH).toBe(`C:\\probe${SEP}C:\\b`);
  });

  it("copies without overrides and ignores undefined values", () => {
    const base = { A: "1" };
    expect(mergeSpawnEnv(base)).toEqual({ A: "1" });
    expect(mergeSpawnEnv(base, null)).toEqual({ A: "1" });
    expect(mergeSpawnEnv(base, { A: undefined })).toEqual({ A: "1" });
    expect(mergeSpawnEnv(base, { B: "2" })).toEqual({ A: "1", B: "2" });
    // The base map must not be mutated: the same process.env is reused per start.
    expect(base).toEqual({ A: "1" });
  });
});

describe("daemon PATH handoff (regression)", () => {
  // Mirrors apps/laji-agent/src/main/index.ts: the spawn environment built from
  // the encrypted key store never carries PATH, so the search path has to come
  // from the inherited environment. The old code read `env.PATH` off that fresh
  // object (always "") and replaced PATH with the sidecar dir alone, which made
  // every bare-name executable inside `run_terminal` unresolvable.
  it("keeps the inherited search path when the host prefixes the sidecar bin", () => {
    const inherited: NodeJS.ProcessEnv = { Path: `C:\\Windows\\System32${SEP}D:\\soft\\nvm4w\\nodejs` };
    const sidecarBin = "C:\\Users\\EDY\\AppData\\Local\\laji-dev\\apps\\laji-agent\\resources\\bin";

    const key = envKeyOf(inherited, "PATH") ?? "PATH";
    const spawnEnv: Record<string, string> = {
      LAJI_API_KEY: "secret",
      [key]: prependPathValue(inherited[key] ?? "", sidecarBin, SEP),
    };

    const child = mergeSpawnEnv(inherited, spawnEnv);
    const pathKeys = Object.keys(child).filter((k) => k.toLowerCase() === "path");
    expect(pathKeys).toHaveLength(1);

    const entries = (child[pathKeys[0] ?? "PATH"] ?? "").split(SEP);
    expect(entries[0]).toBe(sidecarBin);
    expect(entries).toContain("D:\\soft\\nvm4w\\nodejs");
    expect(child.LAJI_API_KEY).toBe("secret");
  });

  it("hands the merged search path to a real child process", () => {
    // Guards the part that cannot be proven from pure functions: that Node/OS
    // actually deliver one variable with the full value, rather than keeping the
    // variant spelling and dropping the inherited entries.
    const inherited: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      Path: `C:\\Windows\\System32${SEP}D:\\soft\\nvm4w\\nodejs`,
    };
    const child = mergeSpawnEnv(inherited, {
      PATH: `C:\\sidecar${SEP}C:\\Windows\\System32${SEP}D:\\soft\\nvm4w\\nodejs`,
    });

    const probe = spawnSync(
      process.execPath,
      ["-e", "require('node:fs').writeSync(1, JSON.stringify({ PATH: process.env.PATH, Path: process.env.Path }))"],
      { env: child, encoding: "utf8" },
    );

    expect(probe.status).toBe(0);
    const seen = JSON.parse(probe.stdout) as { PATH?: string; Path?: string };
    const value = seen.PATH ?? seen.Path ?? "";
    expect(value.split(SEP)).toContain("D:\\soft\\nvm4w\\nodejs");
    expect(value.split(SEP)[0]).toBe("C:\\sidecar");
  });
});
