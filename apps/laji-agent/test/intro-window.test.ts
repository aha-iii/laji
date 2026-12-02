import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: { on: () => undefined, removeListener: () => undefined },
  screen: { getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
}));

import { introCapFor, shouldPlayIntro } from "../src/main/intro-window";

describe("shouldPlayIntro", () => {
  it("plays the intro by default", () => {
    expect(shouldPlayIntro({})).toBe(true);
  });

  it("honours LAJI_SKIP_INTRO", () => {
    expect(shouldPlayIntro({ LAJI_SKIP_INTRO: "1" })).toBe(false);
  });
});

describe("introCapFor", () => {
  it("falls back to the default cap when the length is unknown", () => {
    expect(introCapFor(null)).toBe(15_000);
    expect(introCapFor(Number.NaN)).toBe(15_000);
    expect(introCapFor(0)).toBe(15_000);
  });

  it("adds slack to a known length so the cap never truncates playback", () => {
    expect(introCapFor(8.065)).toBe(13_065);
  });
});
