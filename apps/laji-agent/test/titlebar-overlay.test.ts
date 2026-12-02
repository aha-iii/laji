import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), "laji-chrome-")) },
  BrowserWindow: class {},
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  session: {},
  shell: {},
}));

import { titleBarOverlayColors } from "../src/main/window";

describe("titleBarOverlayColors", () => {
  it("gives an accentless builtin skin the sea colour, not the neutral fallback", () => {
    expect(titleBarOverlayColors("dark", false, "whale-pond")).toEqual({
      color: "#0a2942",
      symbolColor: "#dff2ff",
    });
  });

  it("keeps the sea colour when the settings modal dims the window", () => {
    const dimmed = titleBarOverlayColors("dark", true, "whale-pond");
    expect(dimmed.color).not.toBe("#0a2942");
    expect(dimmed.color).not.toBe("#181818");
    expect(dimmed.symbolColor).toBe("#dff2ff");
  });

  it("still honours a wallpaper tint over the skin colour", () => {
    expect(titleBarOverlayColors("dark", false, "whale-pond", "green", "#8899aa").color).toBe("#8899aa");
  });

  it("falls back to the theme default for an unknown skin", () => {
    expect(titleBarOverlayColors("dark", false, "no-such-skin").color).toBe("#181818");
    expect(titleBarOverlayColors("light", false, "no-such-skin").color).toBe("#ffffff");
  });
});
