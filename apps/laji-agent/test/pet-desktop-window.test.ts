// 桌面宠物层的契约测试。
//
// 这块窗铺满整屏且置顶，任何一环静默失效，现象都会变成「桌面点不动」或
// 「宠物点不到」，而代码本身一句错话都不报。所以这里锁的是那几处会静默坏掉的接缝：
// 入口没打包、preload 没编译、两侧 channel 写岔、默认没穿透、默认就开着。
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";

const APP_DIR = path.resolve(__dirname, "..");
const CHANNEL = "pet:set-interactive";

function read(rel: string): string {
  return fs.readFileSync(path.join(APP_DIR, rel), "utf8");
}

describe("desktop pet window", () => {
  it("registers the pet page as a vite entry and ships the html", () => {
    expect(fs.existsSync(path.join(APP_DIR, "src/renderer/pet.html"))).toBe(true);
    // 少了这条入口 → 主进程 loadFile 打到不存在的 pet.html：窗口一片空，
    // 却仍然是全屏置顶，比直接报错更难查。
    expect(read("vite.config.mts")).toMatch(/pet:\s*resolve\(here,\s*"src\/renderer\/pet\.html"\)/);
  });

  it("compiles the pet preload in the esbuild step", () => {
    const esbuild = read("esbuild.mjs");
    // 少了 preload → window.lajiPet 永远 undefined，命中检测整条链静默失效。
    expect(esbuild).toContain('"src/preload/pet.ts"');
    expect(esbuild).toContain('"dist/preload/pet.cjs"');
    // 声明了却没人构建等于没有：必须真的在 all 里。
    expect(esbuild).toMatch(/all\s*=\s*\[[^\]]*petPreloadOptions/s);
  });

  it("serves the pet page from the dev server while vite is running", () => {
    // dev 态 dist 里的 pet.html 不是手上正在改的版本；只走 loadFile 会渲染旧产物，
    // 改动看起来“没生效”，实际是加载错了包。
    expect(read("src/main/pet-window.ts")).toMatch(/\$\{devUrl\}\/pet\.html/);
    expect(read("src/main/index.ts")).toContain("devServerUrl: DEV_SERVER_URL");
  });

  it("uses one channel name on both sides of the pass-through switch", () => {
    const preload = read("src/preload/pet.ts");
    const main = read("src/main/pet-window.ts");
    expect(preload).toContain(CHANNEL);
    expect(main).toContain(CHANNEL);
    // 检查穿透开关和主进程主动推送的光标位置这两条通道。
    expect([...new Set(preload.match(/pet:[a-z-]+/g) ?? [])].sort()).toEqual(["pet:cursor", CHANNEL]);
    expect(main).toContain('"pet:cursor"');
  });

  it("starts fully click-through so the desktop stays usable", () => {
    const main = read("src/main/pet-window.ts");
    // 默认不穿透 = 一块全屏置顶窗吃掉所有点击，用户看到的现象是「系统卡死」。
    expect(main).toContain("setIgnoreMouseEvents(true, { forward: true })");
    expect(main).toMatch(/focusable:\s*false/);
    expect(main).toContain('setAlwaysOnTop(true, "screen-saver")');
    expect(main).toMatch(/transparent:\s*true/);
  });

  it("stays off by default and normalizes to a boolean", () => {
    // 默认开 = 升级后凭空多出一块全屏窗，用户不知道哪来的。
    expect(DEFAULT_SETTINGS.petDesktop).toBe(false);
    expect(normalizeSettings({ petDesktop: true }).petDesktop).toBe(true);
    expect(normalizeSettings({ petDesktop: "yes" }).petDesktop).toBe(false);
    expect(normalizeSettings({}).petDesktop).toBe(false);
  });

  it("styles the pet it reuses from the main window", () => {
    const css = read("src/renderer/pet.css");
    // 复用了 PetLayer 却没带样式 → 宠物叠在左上角、气泡没底、整层挡住鼠标。
    expect(css).toContain(".nd-pet-layer");
    expect(css).toContain(".nd-pet__art");
    expect(css).toContain(".nd-pet__bubble");
    expect(css).toMatch(/pointer-events:\s*none/);
  });

  it("wires the window into app lifecycle, not just the setting", () => {
    const index = read("src/main/index.ts");
    // 只加设置不建窗 = 开关点了没反应；不 dispose = 退出时进程不结束。
    expect(index).toContain("createPetWindowController");
    expect(index).toContain("petRef?.setEnabled(store.settings.petDesktop)");
    expect(index).toContain("petRef?.dispose()");
  });
});
