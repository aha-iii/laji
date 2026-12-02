import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";
import {
  activityStreamScaleFromResolved,
  applyTypographyVars,
  resolveTypography,
  type TypographyStyleHost,
} from "../src/shared/typography";

describe("typography", () => {
  it("normalizes unknown font ids to defaults", () => {
    const s = normalizeSettings({
      uiFontSize: "99",
      harnessFontSize: "xx",
      editorFontSize: "big",
      uiFont: "comic",
      monoFont: "nope",
    });
    expect(s.uiFontSize).toBe(DEFAULT_SETTINGS.uiFontSize);
    expect(s.harnessFontSize).toBe(DEFAULT_SETTINGS.harnessFontSize);
    expect(s.editorFontSize).toBe(DEFAULT_SETTINGS.editorFontSize);
    expect(s.uiFont).toBe(DEFAULT_SETTINGS.uiFont);
    expect(s.monoFont).toBe(DEFAULT_SETTINGS.monoFont);
  });

  it("resolves CSS values from settings", () => {
    const t = resolveTypography({
      ...DEFAULT_SETTINGS,
      uiFontSize: "13",
      harnessFontSize: "11",
      editorFontSize: "14",
      uiFont: "yahei",
      monoFont: "consolas",
    });
    expect(t.vscodeFontSize).toBe("13px");
    expect(t.answerSize).toBe("14px");
    expect(t.harnessSize).toBe("11px");
    expect(t.editorFontSize).toBe("14px");
    expect(t.vscodeFontFamily).toContain("YaHei");
    expect(t.editorFontFamily).toContain("Consolas");
  });

  it("derives activity-stream secondary from timeline meta; tag/micro from UI + harness", () => {
    const t = resolveTypography({
      ...DEFAULT_SETTINGS,
      uiFontSize: "18",
      harnessFontSize: "16",
      timelineMetaFontSize: "15",
    });
    const scale = activityStreamScaleFromResolved(t);
    expect(t.timelineMetaSize).toBe("15px");
    expect(scale.secondary).toBe("15px");
    expect(scale.tag).toBe("16px");
    expect(scale.micro).toBe("14px");
    expect(scale.iconPx).toBe("18px");
    expect(scale.chevPx).toBe("13.5px");
  });

  it("migrates missing timeline meta from ui size minus one", () => {
    const s = normalizeSettings({ uiFontSize: "16", harnessFontSize: "14" });
    expect(s.timelineMetaFontSize).toBe("15");
  });

  it("writes CSS variables on a host element", () => {
    const vars = new Map<string, string>();
    const host = {
      style: {
        setProperty(name: string, value: string) {
          vars.set(name, value);
        },
        getPropertyValue(name: string) {
          return vars.get(name) ?? "";
        },
      },
    } as TypographyStyleHost & { style: { getPropertyValue(name: string): string } };
    applyTypographyVars(host, {
      ...DEFAULT_SETTINGS,
      harnessFontSize: "12",
      timelineMetaFontSize: "11",
    });
    expect(host.style.getPropertyValue("--as-fs-harness")).toBe("12px");
    expect(host.style.getPropertyValue("--laji-font-size")).toBe("14px");
    expect(host.style.getPropertyValue("--laji-as-secondary")).toBe("11px");
    expect(host.style.getPropertyValue("--laji-as-tag")).toBe("12px");
  });
});
