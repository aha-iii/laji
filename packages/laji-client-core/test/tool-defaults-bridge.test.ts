import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import {
  codeToolDefaultsPath,
  composerStateFor,
  desktopToolDefaultsPath,
  emptyToolDefaultsFile,
  newerComposerState,
  parseToolDefaultsFile,
  parseToolPicks,
  picksForSession,
  picksForWorkspace,
  readToolDefaultsFile,
  sessionPicksMap,
  toolDefaultsKey,
  writeToolDefaultsFile,
  type ComposerState,
  type ToolDefaultsFile,
} from "../src/shared/tool-defaults-bridge";

describe("tool-defaults-bridge", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-tool-defaults-"));
    env = { LAJI_DATA_DIR: dir };
  });

  it("puts both directions under the shared data root", () => {
    expect(desktopToolDefaultsPath(env)).toBe(path.join(dir, "desktop-tool-defaults.json"));
    expect(codeToolDefaultsPath(env)).toBe(path.join(dir, "code-tool-defaults.json"));
  });

  it("round-trips workspace defaults and per-task picks", () => {
    const file = desktopToolDefaultsPath(env);
    const written = writeToolDefaultsFile(file, {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "d:/projects/demo": { skills: ["review"], connectors: ["github"], experts: [] } },
      bySession: { "d:/projects/demo": { "run-1": { skills: [], connectors: [], experts: ["verifier"] } } },
    });
    expect(written.updatedAtMs).toBeGreaterThan(0);
    expect(readToolDefaultsFile(file)).toEqual(written);
    expect(picksForWorkspace(written, "D:\\Projects\\Demo")).toEqual({
      skills: ["review"],
      connectors: ["github"],
      experts: [],
    });
    expect(picksForSession(written, "D:\\Projects\\Demo", "run-1")).toEqual({
      skills: [],
      connectors: [],
      experts: ["verifier"],
    });
    expect(picksForSession(written, "D:\\Projects\\Demo", "run-2")).toBeNull();
  });

  it("matches workspaces case-insensitively so the two writers' keys interoperate", () => {
    const file = desktopToolDefaultsPath(env);
    // Code writes lowercase keys; the Agent looks the same workspace up with its own casing.
    const written = writeToolDefaultsFile(file, {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "d:/projects/demo": { skills: ["a"], connectors: [], experts: [] } },
      bySession: { "d:/projects/demo": { draft: { skills: [], connectors: ["b"], experts: [] } } },
    });
    expect(sessionPicksMap(written, "D:\\Projects\\Demo").sessions.draft).toEqual({
      skills: [],
      connectors: ["b"],
      experts: [],
    });
  });

  it("drops empty entries and mistyped fields instead of writing them", () => {
    const file = desktopToolDefaultsPath(env);
    const written = writeToolDefaultsFile(file, {
      ...emptyToolDefaultsFile(),
      byWorkspace: {
        "d:/empty": { skills: [], connectors: [], experts: [] },
        "d:/good": { skills: ["ok", 42, "  "] as unknown as string[], connectors: [], experts: [] },
      },
      bySession: {},
    });
    expect(Object.keys(written.byWorkspace)).toEqual(["d:/good"]);
    expect(written.byWorkspace["d:/good"]).toEqual({ skills: ["ok"], connectors: [], experts: [] });
  });

  it("round-trips the composer state and keeps fields the writer did not set absent", () => {
    const file = desktopToolDefaultsPath(env);
    const written = writeToolDefaultsFile(file, {
      ...emptyToolDefaultsFile(),
      byWorkspaceComposer: {
        "d:/projects/demo": { mode: "plan", sandboxScope: "read_only", modelId: "anthropic/claude", updatedAtMs: 10 },
      },
    });
    expect(composerStateFor(written, "D:\\Projects\\Demo")).toEqual({
      mode: "plan",
      sandboxScope: "read_only",
      memoryPolicy: undefined,
      modelId: "anthropic/claude",
      updatedAtMs: 10,
    });
    expect(readToolDefaultsFile(file)).toEqual(written);
  });

  it("drops a mistyped composer value instead of shipping it across processes", () => {
    const parsed = parseToolDefaultsFile(
      JSON.stringify({
        version: 1,
        byWorkspaceComposer: {
          "/w/one": { mode: "yolo", sandboxScope: "unrestricted", memoryPolicy: "off", updatedAtMs: 5 },
          "/w/two": { mode: "ask", updatedAtMs: "later" },
        },
      }),
    );
    expect(parsed.byWorkspaceComposer["/w/one"]).toEqual({
      mode: undefined,
      sandboxScope: "unrestricted",
      memoryPolicy: "off",
      modelId: undefined,
      updatedAtMs: 5,
    });
    expect(parsed.byWorkspaceComposer["/w/two"]).toEqual({
      mode: "ask",
      sandboxScope: undefined,
      memoryPolicy: undefined,
      modelId: undefined,
      updatedAtMs: 0,
    });
  });

  it("takes the newer composer state (LWW) and keeps the old one otherwise", () => {
    const mine: ComposerState = { mode: "ask", updatedAtMs: 20 };
    const theirs: ComposerState = { mode: "plan", updatedAtMs: 30 };
    expect(newerComposerState(mine, theirs)).toBe(theirs);
    expect(newerComposerState(theirs, mine)).toBe(theirs);
    expect(newerComposerState(undefined, theirs)).toBe(theirs);
  });

  it("treats a missing / malformed / wrong-version file as empty", () => {
    expect(readToolDefaultsFile(path.join(dir, "nope.json"))).toEqual(emptyToolDefaultsFile());
    expect(parseToolDefaultsFile("not json")).toEqual(emptyToolDefaultsFile());
    expect(parseToolDefaultsFile('{"version":2,"byWorkspace":{}}')).toEqual(emptyToolDefaultsFile());
    expect(parseToolPicks("nope")).toEqual({ skills: [], connectors: [], experts: [] });
  });

  it("changes the key only when the picks change (not on a re-stamp)", () => {
    const a: ToolDefaultsFile = {
      ...emptyToolDefaultsFile(),
      byWorkspace: { "d:/demo": { skills: ["x"], connectors: [], experts: [] } },
    };
    expect(toolDefaultsKey({ ...a, updatedAtMs: 1 })).toBe(toolDefaultsKey({ ...a, updatedAtMs: 99 }));
    const b: ToolDefaultsFile = { ...a, byWorkspace: { "d:/demo": { skills: ["y"], connectors: [], experts: [] } } };
    expect(toolDefaultsKey(b)).not.toBe(toolDefaultsKey(a));
  });
});
