import { describe, expect, it } from "vitest";

import { listTopLevelWindows } from "../src/main/win32-windows";

// koffi registers *named* types (struct / proto) in one process-global registry and
// throws `Duplicate type name '<name>'` on a second declaration. Declaring them inside
// the per-call helper therefore made every enumeration after the first return an empty
// list (error swallowed, window snapping silently gone). These tests lock the memo.
const onWindows = process.platform === "win32";

describe("listTopLevelWindows", () => {
  it.skipIf(!onWindows)("repeats without a duplicate type name warning", () => {
    const warns: string[] = [];
    const log = { warn: (m: string) => warns.push(m) };

    const first = listTopLevelWindows(log);
    const second = listTopLevelWindows(log);
    const third = listTopLevelWindows(log);

    expect(warns.filter((w) => /Duplicate type name/i.test(w))).toEqual([]);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
  });

  it.skipIf(!onWindows)("still describes real windows on every call", () => {
    const first = listTopLevelWindows();
    const second = listTopLevelWindows();
    expect(second.length).toBe(first.length);
    expect(second.length).toBeGreaterThan(0);
    for (const w of second) {
      expect(w.rect.right).toBeGreaterThan(w.rect.left);
      expect(w.rect.bottom).toBeGreaterThan(w.rect.top);
      expect(w.title).not.toBe("");
    }
  });

  it("returns an empty list on non-Windows platforms", () => {
    if (onWindows) return;
    expect(listTopLevelWindows()).toEqual([]);
  });
});
