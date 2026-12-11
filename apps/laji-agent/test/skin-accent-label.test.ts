import { describe, expect, it } from "vitest";

import { translate } from "../src/renderer/i18n";
import { accentLabel } from "../src/renderer/skin-accent-label";

const t = (key: Parameters<typeof translate>[1]) => translate("zh-CN", key);

describe("accentLabel", () => {
  it("prefers the pack's own name", () => {
    expect(accentLabel("calm", { accentNames: { calm: "深海静水" } }, t)).toBe("深海静水");
  });

  it("falls back to the built-in catalogue when the pack declares nothing", () => {
    // 装上去的包常常比 app 里的译名表旧：没有 accentNames 也得显示中文，而不是 `calm`。
    expect(accentLabel("calm", undefined, t)).toBe("深海静水");
    expect(accentLabel("graphite", {}, t)).toBe("暗色");
  });

  it("returns the raw id instead of a catalogue key when nothing is registered", () => {
    // translate() 会把未知 key 原样吐回来；直接渲染就成了 settings.skin.accent.xxx。
    expect(t("settings.skin.accent.unknownPackAccent" as never)).toBe(
      "settings.skin.accent.unknownPackAccent",
    );
    expect(accentLabel("unknownPackAccent", undefined, t)).toBe("unknownPackAccent");
  });
});
