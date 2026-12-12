import { describe, expect, it } from "vitest";

import { contentSecurityPolicy } from "../src/main/csp";

/** Split the policy string into `directive -> tokens` for assertions. */
function directives(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...tokens] = part.trim().split(/\s+/);
    if (name) out.set(name, tokens);
  }
  return out;
}

describe("contentSecurityPolicy", () => {
  it("allows the plugin scheme for scripts, styles and images", () => {
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("script-src")).toContain("laji-plugin:");
    expect(d.get("style-src")).toContain("laji-plugin:");
    expect(d.get("img-src")).toContain("laji-plugin:");
  });

  it("lets the renderer reach a plugin's loopback server through the proxy", () => {
    // `laji-plugin://<id>/__proxy/...` 是渲染层访问插件本地服务（以及它发的音频）的唯一通道：
    // 回环 http 本身始终不在 connect-src 里。
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("connect-src")).toContain("laji-plugin:");
    expect(d.get("media-src")).toContain("laji-plugin:");
    expect(d.get("connect-src")).not.toContain("http://127.0.0.1");
  });

  it("keeps production script-src free of inline and eval", () => {
    const scriptSrc = directives(contentSecurityPolicy(null)).get("script-src") ?? [];
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain("blob:");
  });

  it("lets the renderer fetch studio media for copy-image", () => {
    // 产物面板「复制图片」在渲染层 fetch(laji-media://…) 再写剪贴板；缺了这条，
    // fetch 被 CSP 拦成 Failed to fetch，而 <img> 缩略图照常显示，很难看出是策略问题。
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("connect-src")).toContain("laji-media:");
    expect(d.get("img-src")).toContain("laji-media:");
  });

  it("lets the renderer fetch an inline data:/blob: image for copy-image", () => {
    // 聊天里的缩略图是 data: URL（刚粘贴的是 blob:），「复制图片」要 fetch 它再写剪贴板。
    // connect-src 少了这两项时复制静默失败：菜单点了没反应，粘出来还是上一张图。
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("connect-src")).toContain("data:");
    expect(d.get("connect-src")).toContain("blob:");
  });

  it("lets an artifact dialog frame its own pdf and html", () => {
    // 产物预览弹框用 <iframe> 看 pdf / html，源是 laji-media:；frame-src 不包含它时
    // 表现为「弹框开了、里面是白屏」，控制台才看到 Refused to frame。
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("frame-src")).toContain("laji-media:");
    expect(d.get("frame-src")).toContain("laji-plugin:");
  });

  it("still denies by default and pins the base", () => {
    const d = directives(contentSecurityPolicy(null));
    expect(d.get("default-src")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
  });

  it("keeps the dev server additions scoped to development", () => {
    const dev = directives(contentSecurityPolicy("http://localhost:5173"));
    expect(dev.get("script-src")).toContain("'unsafe-eval'");
    expect(dev.get("connect-src")).toContain("ws://localhost:5173");
    const prod = directives(contentSecurityPolicy(null));
    expect(prod.get("connect-src")).not.toContain("ws://localhost:5173");
  });
});
