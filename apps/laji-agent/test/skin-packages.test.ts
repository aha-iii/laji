import { describe, expect, it } from "vitest";

import { SKIN_PACKAGES } from "@laji/ui/skins/index";

import { builtinSkinTheme, skinAccentChoices, WORKBENCH_SKINS } from "../src/shared/settings";

describe("workbench skin packages", () => {
  it("keeps selectable built-ins within the component-package registry", () => {
    // mystic / food 已不再作为内置皮肤注册（改为皮肤包分发），但其组件骨架与
    // accents 元数据仍由 @laji/ui/skins 提供；可选内置必须落在骨架注册表内。
    const selectable = WORKBENCH_SKINS.filter((s) => !s.pending)
      .map((s) => s.id)
      .filter((id) => id !== "default");

    const packageIds = new Set(SKIN_PACKAGES.map((p: { id: string }) => p.id));
    for (const id of selectable) {
      expect(packageIds.has(id)).toBe(true);
    }
    // 骨架注册表必须齐全：terminal / glass / aurora / whale-pond（内置）+ mystic / food（皮肤包 skeleton 用）
    expect([...packageIds].sort()).toEqual(["aurora", "food", "glass", "mystic", "studio", "terminal", "whale-pond"]);
  });

  it("points every package at an existing stylesheet", () => {
    for (const pack of SKIN_PACKAGES) {
      expect(pack.stylesheet).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+\.css$/);
    }
  });

  it("offers a stylesheet or a session view for every package", () => {
    for (const pack of SKIN_PACKAGES) {
      expect(Boolean(pack.stylesheet ?? pack.sessionView)).toBe(true);
    }
  });

  it("keeps the shared builtin accent table in sync with package accents", () => {
    // shared/settings.ts 不 import @laji/ui（避免 React 进主进程 bundle），
    // 自带一份 BUILTIN_SKIN_ACCENTS —— 这里锁住两边相等，改 accents 必须两边同步。
    // default 无变体（跟随主题），不在 SKIN_PACKAGES 里。
    for (const pack of SKIN_PACKAGES) {
      expect([...skinAccentChoices(pack.id)]).toEqual([...pack.accents]);
    }
    expect(skinAccentChoices("default")).toEqual([]);
  });

  it("keeps the shared forced-theme table in sync with package metadata", () => {
    // 同上：BUILTIN_SKIN_THEME 是 settings.ts 里的另一份表，仅声明强色的皮肤。
    for (const pack of SKIN_PACKAGES) {
      expect(builtinSkinTheme(pack.id)).toBe(pack.theme);
      // 深浅混排的皮肤（glass）逐变体对齐，未登记的变体回落到皮肤级 theme。
      for (const accent of pack.accents) {
        expect(builtinSkinTheme(pack.id, accent)).toBe(pack.themeByAccent?.[accent] ?? pack.theme);
      }
    }
    expect(builtinSkinTheme("default")).toBeUndefined();
  });
});
