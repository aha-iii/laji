import { computeMountedRunIds, type RunWindowInput } from "@laji/ui/hooks/useRunMountWindow";
import { describe, expect, it } from "vitest";

/** 视口是 [0, 800]；行坐标用正负数表达「在视口上方/下方多远」。 */
const viewport = { top: 0, bottom: 800 };

function input(overrides: Partial<RunWindowInput> = {}): RunWindowInput {
  return {
    runIds: ["a", "b"],
    mode: "window",
    viewport,
    rows: new Map(),
    terminalRunIds: new Set(["a", "b"]),
    pinned: new Set<string>(),
    cachedHeights: new Map(),
    previouslyMounted: new Set(["a", "b"]),
    lookaheadPx: 320,
    ...overrides,
  };
}

/** 行 [a] 远在视口上方，行 [b] 在视口内。 */
function farAboveA(): Map<string, { top: number; bottom: number }> {
  return new Map([
    ["a", { top: -5000, bottom: -4900 }],
    ["b", { top: 100, bottom: 400 }],
  ]);
}

describe("computeMountedRunIds", () => {
  it("卸载：终态、远离视口、且缓存过高度", () => {
    const mounted = computeMountedRunIds(
      input({ rows: farAboveA(), cachedHeights: new Map([["a", 100]]) }),
    );
    expect(mounted.has("a")).toBe(false);
    expect(mounted.has("b")).toBe(true);
  });

  it("不卸载：非终态轮一律常驻", () => {
    const mounted = computeMountedRunIds(
      input({
        rows: farAboveA(),
        cachedHeights: new Map([["a", 100]]),
        terminalRunIds: new Set(["b"]),
      }),
    );
    expect(mounted.has("a")).toBe(true);
  });

  it("不卸载：pin（含待决交互）之后常驻", () => {
    const mounted = computeMountedRunIds(
      input({
        rows: farAboveA(),
        cachedHeights: new Map([["a", 100]]),
        pinned: new Set(["a"]),
      }),
    );
    expect(mounted.has("a")).toBe(true);
  });

  it("不卸载：没有缓存高度时不换占位（否则下方内容会跳）", () => {
    const mounted = computeMountedRunIds(input({ rows: farAboveA() }));
    expect(mounted.has("a")).toBe(true);
  });

  it("不卸载：视口 ± lookahead 内的终态轮保持挂载", () => {
    const mounted = computeMountedRunIds(
      input({
        rows: new Map([["a", { top: -500, bottom: -300 }]]),
        cachedHeights: new Map([["a", 200]]),
      }),
    );
    expect(mounted.has("a")).toBe(true);
  });

  it("full 档：全部挂载，不做任何卸载", () => {
    const mounted = computeMountedRunIds(
      input({ mode: "full", rows: farAboveA(), cachedHeights: new Map([["a", 100]]) }),
    );
    expect(mounted).toEqual(new Set(["a", "b"]));
  });
});
