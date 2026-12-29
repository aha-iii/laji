import { afterEach, describe, expect, it } from "vitest";

import { ensureDevAgentDataDir, inferDevMirrorRoot } from "../src/main/ensure-dev-agent-data-dir";

describe("ensureDevAgentDataDir", () => {
  const prevData = process.env.LAJI_DATA_DIR;
  const prevConfig = process.env.LAJI_CONFIG_DIR;
  const prevLocal = process.env.LOCALAPPDATA;

  afterEach(() => {
    if (prevData === undefined) delete process.env.LAJI_DATA_DIR;
    else process.env.LAJI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  });

  it("infers laji-dev mirror root from app path", () => {
    expect(inferDevMirrorRoot("C:\\Users\\u\\AppData\\Local\\laji-dev\\apps\\laji-agent")).toBe(
      "C:\\Users\\u\\AppData\\Local\\laji-dev",
    );
  });

  it("defaults missing env to shared %LOCALAPPDATA%\\laji (not laji-dev)", () => {
    delete process.env.LAJI_DATA_DIR;
    delete process.env.LAJI_CONFIG_DIR;
    process.env.LOCALAPPDATA = "C:\\Users\\u\\AppData\\Local";
    const logs: string[] = [];
    ensureDevAgentDataDir(
      "C:\\Users\\u\\AppData\\Local\\laji-dev\\apps\\laji-agent",
      false,
      { info: (m) => logs.push(m), warn: () => {}, error: () => {} },
      "win32",
    );
    expect(process.env.LAJI_DATA_DIR).toBe("C:\\Users\\u\\AppData\\Local\\laji");
    expect(process.env.LAJI_CONFIG_DIR).toBe("C:\\Users\\u\\AppData\\Local\\laji");
    expect(logs[0]).toMatch(/shared with packaged/);
  });

  it("no-ops when packaged or when both overrides are set", () => {
    process.env.LAJI_DATA_DIR = "D:\\custom-data";
    process.env.LAJI_CONFIG_DIR = "D:\\custom-config";
    ensureDevAgentDataDir("C:\\x\\laji-dev\\apps\\laji-agent", false, {
      info: () => {},
      warn: () => {},
      error: () => {},
    });
    expect(process.env.LAJI_DATA_DIR).toBe("D:\\custom-data");
    ensureDevAgentDataDir("C:\\x", true, { info: () => {}, warn: () => {}, error: () => {} });
    expect(process.env.LAJI_DATA_DIR).toBe("D:\\custom-data");
  });
});
