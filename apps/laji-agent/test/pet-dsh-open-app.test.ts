import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { createDshPetBridge } from "../src/main/pet-dsh";

const quiet = { info: () => {}, warn: () => {}, child() { return quiet; } } as unknown as Parameters<typeof createDshPetBridge>[0]["log"];

function readLines(dir: string): Array<Record<string, unknown>> {
  const file = path.join(dir, "pet-link", "laji.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("dsh pet bridge — open-app command", () => {
  it("writes the app name as its own command line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-link-"));
    const bridge = createDshPetBridge({ userDataDir: dir, log: quiet });
    expect(bridge.openApp("豆包")).toBe(true);
    expect(readLines(dir)).toEqual([
      expect.objectContaining({ agent: "laji", event: "pet/open-app", app: "豆包" }),
    ]);
    bridge.dispose();
  });

  it("does not let state de-duplication swallow a repeated command", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-link-"));
    const bridge = createDshPetBridge({ userDataDir: dir, log: quiet });
    bridge.openApp("豆包");
    // 同一条状态行会被去重，但「再开一次」是指令，不是状态，必须照写。
    bridge.push({ type: "sending", active: true });
    bridge.openApp("豆包");
    bridge.push({ type: "sending", active: true });
    const lines = readLines(dir);
    const commands = lines.filter((l) => l.event === "pet/open-app");
    expect(commands).toHaveLength(2);
    // 状态行照常落盘（指令行没有把状态通道挤掉）。
    expect(lines.filter((l) => l.state === "thinking").length).toBeGreaterThanOrEqual(1);
    bridge.dispose();
  });

  it("stays silent for blank names and after dispose", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-link-"));
    const bridge = createDshPetBridge({ userDataDir: dir, log: quiet });
    expect(bridge.openApp("   ")).toBe(false);
    expect(readLines(dir)).toHaveLength(0);
    bridge.dispose();
    expect(bridge.openApp("豆包")).toBe(false);
    expect(readLines(dir)).toHaveLength(0);
  });
});
