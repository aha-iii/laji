import { describe, expect, it } from "vitest";

import { isDragPastThreshold } from "../../../packages/laji-ui/src/precise-drag-select";

describe("isDragPastThreshold", () => {
  it("stays idle inside the 3px slop", () => {
    expect(isDragPastThreshold(10, 10, 12, 10)).toBe(false);
    expect(isDragPastThreshold(10, 10, 10, 12)).toBe(false);
  });

  it("arms once the pointer leaves the slop", () => {
    expect(isDragPastThreshold(10, 10, 14, 10)).toBe(true);
    expect(isDragPastThreshold(10, 10, 10, 14)).toBe(true);
  });
});
