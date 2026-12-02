import { describe, expect, it } from "vitest";

import { explainLoadError } from "../src/renderer/plugin-error-text";

describe("explainLoadError", () => {
  it("把缺宿主服务的 TypeError 翻成用户读得懂的一句话", () => {
    expect(explainLoadError("ctx.effect is not a function")).toBe(
      "它要 DSH 宿主的「插件生命周期」(effect)，Laji 没有这项服务",
    );
    expect(explainLoadError("TypeError: ctx.slots is not a function")).toContain("「设置页插槽」(slots)");
  });

  it("非 this 上下文读空的形态也认", () => {
    expect(explainLoadError("Cannot read properties of undefined (reading 'webServer')")).toContain(
      "「内置 Web 服务」(webServer)",
    );
  });

  it("不认识的异常原样返回，不编造原因", () => {
    const raw = "Failed to fetch dynamically imported module";
    expect(explainLoadError(raw)).toBe(raw);
    expect(explainLoadError("ctx.somethingElse is not a function")).toBe(
      "它要 DSH 宿主的 somethingElse 服务，Laji 没有",
    );
  });
});
