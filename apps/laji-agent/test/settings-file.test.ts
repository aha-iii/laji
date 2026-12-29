import { describe, expect, it } from "vitest";

import {
  parseSettingsFile,
  parseUserSettingsDocument,
  serializeUserSettingsDocument,
} from "../src/shared/settings-file";
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";

describe("settings-file", () => {
  it("round-trips normalized settings and session", () => {
    const doc = parseUserSettingsDocument(
      serializeUserSettingsDocument({
        settings: {
          ...DEFAULT_SETTINGS,
          uiFontSize: "16",
          harnessFontSize: "12",
          locale: "en",
        },
        session: {
          ...parseUserSettingsDocument(null).session,
          recentWorkspaces: [{ path: "/w/demo", name: "demo", lastOpenedMs: 1, kind: "folder" }],
          currentWorkspace: "/w/demo",
        },
      }),
    );
    expect(doc.settings.uiFontSize).toBe("16");
    expect(doc.settings.harnessFontSize).toBe("12");
    expect(doc.settings.locale).toBe("en");
    expect(doc.session.currentWorkspace).toBe("/w/demo");
  });

  it("falls back on corrupt json", () => {
    expect(parseSettingsFile("{")).toEqual(DEFAULT_SETTINGS);
  });

  /**
   * Note (narration) rows are always rendered flat — no fold row, no `Note · …` label. The old
   * `noteCollapsible` switch (2026-10-03) is gone; a settings file that still carries it must
   * load cleanly, with the stale key simply ignored.
   */
  it("ignores the retired noteCollapsible key", () => {
    const s = normalizeSettings({ noteCollapsible: false });
    expect(s).not.toHaveProperty("noteCollapsible");
    const doc = parseUserSettingsDocument(JSON.stringify({ settings: { noteCollapsible: false } }));
    expect(doc.settings).not.toHaveProperty("noteCollapsible");
    expect(doc.settings).toEqual(normalizeSettings({}));
  });

  /**
   * Memory rows and context-compaction rows have independent toggles (both default false =
   * hidden). A merged `showMemoryCompactRows` switch existed briefly on 2026-10-03; settings
   * written by it must keep working when the new keys are absent.
   */
  describe("showMemoryRows / showCompactRows", () => {
    it("default to false (hidden) when missing", () => {
      expect(normalizeSettings({}).showMemoryRows).toBe(false);
      expect(normalizeSettings({}).showCompactRows).toBe(false);
      expect(DEFAULT_SETTINGS.showMemoryRows).toBe(false);
      expect(DEFAULT_SETTINGS.showCompactRows).toBe(false);
    });

    it("keeps explicit values and round-trips", () => {
      const s = normalizeSettings({ showMemoryRows: true, showCompactRows: true });
      expect(s.showMemoryRows).toBe(true);
      expect(s.showCompactRows).toBe(true);
      const doc = parseUserSettingsDocument(
        serializeUserSettingsDocument({
          settings: { ...DEFAULT_SETTINGS, showMemoryRows: true, showCompactRows: false },
          session: parseUserSettingsDocument(null).session,
        }),
      );
      expect(doc.settings.showMemoryRows).toBe(true);
      expect(doc.settings.showCompactRows).toBe(false);
    });

    it("falls back to the legacy merged toggle when new keys are absent", () => {
      expect(normalizeSettings({ showMemoryCompactRows: true }).showMemoryRows).toBe(true);
      expect(normalizeSettings({ showMemoryCompactRows: true }).showCompactRows).toBe(true);
      expect(normalizeSettings({ showMemoryCompactRows: false }).showMemoryRows).toBe(false);
      // 新键优先生效，旧键不再遮蔽。
      expect(normalizeSettings({ showMemoryCompactRows: true, showMemoryRows: false }).showMemoryRows).toBe(false);
    });
  });
});
