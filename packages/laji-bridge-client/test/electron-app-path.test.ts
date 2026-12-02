import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveElectronAppArgvPath } from "../src/electron-app-path";

describe("resolveElectronAppArgvPath", () => {
  it("skips leading electron flags and returns the app directory", () => {
    const fallback = path.resolve(__dirname, "../../../apps/missing");
    const appDir = path.resolve(__dirname, "../../../apps/laji-editor");
    const prev = process.argv;
    process.argv = ["electron.exe", appDir, "--disable-gpu"];
    try {
      expect(resolveElectronAppArgvPath(fallback)).toBe(appDir);
    } finally {
      process.argv = prev;
    }
  });

  it("falls back when only flags are present", () => {
    const fallback = "C:\\fallback\\app";
    const prev = process.argv;
    process.argv = ["electron.exe", "--disable-gpu"];
    try {
      expect(resolveElectronAppArgvPath(fallback)).toBe(fallback);
    } finally {
      process.argv = prev;
    }
  });
});
