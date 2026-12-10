import { describe, expect, it } from "vitest";

import { SESSION_SCENES, sceneFromComposerState } from "@laji/ui/components/SceneChips";
import { en } from "@laji/ui/i18n/en";
import { zhCN } from "@laji/ui/i18n/zh-CN";

describe("new-session scene chips", () => {
  it("maps each scene onto the Agent home's composer policy", () => {
    // 面板与 Agent 首页必须是同一组语义，否则同一个「文档问答」两边含义不同。
    expect(SESSION_SCENES.map((s) => [s.id, s.mode, s.toolSurface])).toEqual([
      ["docs", "auto", "chat"],
      ["code", "auto", "code"],
      ["plan", "plan", "auto"],
    ]);
  });

  it("derives the active scene from the composer state", () => {
    expect(sceneFromComposerState("auto", "chat")).toBe("docs");
    // 面板 Composer 的「只读」mode 就是文档问答（Agent 里叫 chat 工具面）。
    expect(sceneFromComposerState("readonly", "auto")).toBe("docs");
    expect(sceneFromComposerState("auto", "code")).toBe("code");
    expect(sceneFromComposerState("ask", "auto")).toBe("code");
    expect(sceneFromComposerState("plan", "chat")).toBe("plan");
  });

  it("has a label and a hint in both locales", () => {
    for (const scene of SESSION_SCENES) {
      expect(en[scene.labelKey]).toBeTruthy();
      expect(en[scene.hintKey]).toBeTruthy();
      expect(zhCN[scene.labelKey]).toBeTruthy();
      expect(zhCN[scene.hintKey]).toBeTruthy();
    }
    expect(en["home.title"]).toBeTruthy();
    expect(zhCN["home.title"]).toBeTruthy();
    expect(en["home.scene.aria"]).toBeTruthy();
    expect(zhCN["home.scene.aria"]).toBeTruthy();
  });
});
