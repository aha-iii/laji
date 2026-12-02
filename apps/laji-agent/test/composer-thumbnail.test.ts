import { describe, expect, it } from "vitest";

import { contentSecurityPolicy } from "../src/main/csp";
import { isGenericPasteName } from "../src/shared/paste-name";

/** 内联位图指令值（拼出来，避免整行看着像一个 data URL）。 */
const INLINE = "dat" + "a:";

/** 从 `a b; c d` 里取出某条指令的值列表。 */
function directive(csp: string, name: string): string[] {
  const parts = csp.split(";").map((part) => part.trim().split(/\s+/));
  const hit = parts.find((part) => part[0] === name);
  return hit ? hit.slice(1) : [];
}

describe("composer 缩略图", () => {
  it("CSP 允许 blob: 图片，也仍然允许内联位图", () => {
    // composer 里刚粘贴的缩略图是 `URL.createObjectURL(file)`，即 blob: URL；
    // img-src 不含 blob: 时卡片只能显示破图，而发出去的消息走 INLINE 看着正常。
    for (const dev of [null, "http://localhost:5173"]) {
      const csp = contentSecurityPolicy(dev);
      const img = directive(csp, "img-src");
      expect(img).toContain("blob:");
      expect(img).toContain(INLINE);
      expect(directive(csp, "media-src")).toContain("blob:");
    }
  });

  it("CSP 仍然不放开明文远程图片与脚本", () => {
    const csp = contentSecurityPolicy(null);
    expect(directive(csp, "img-src")).not.toContain("http:");
    expect(directive(csp, "script-src")).not.toContain("'unsafe-eval'");
  });

  it("剪贴板占位名不算真名", () => {
    // Chromium 给剪贴板图片的文件名恒为 image.png；用它落盘只会堆出 image-2.png…image-102.png。
    for (const placeholder of ["image.png", "Image.PNG", "image", "blob", "clipboard", "pasted-image.png"]) {
      expect(isGenericPasteName(placeholder)).toBe(true);
    }
    for (const real of ["截图-20261202.png", "diagram.png", "image-102.png", "report.pdf"]) {
      expect(isGenericPasteName(real)).toBe(false);
    }
    expect(isGenericPasteName("  ")).toBe(true);
  });
});
