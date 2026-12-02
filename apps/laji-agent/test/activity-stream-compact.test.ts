import { describe, expect, it } from "vitest";

import { buildStreamLines } from "@laji/ui/activity-stream-lines";
import type { ContextCompactedItem } from "@laji/client-core/shared/model";

function compact(partial: Partial<ContextCompactedItem>): ContextCompactedItem {
  return {
    kind: "contextCompacted",
    id: partial.id ?? "cmp-1",
    beforeTokens: 197_432,
    afterTokens: 62_101,
    messagesBefore: 412,
    messagesAfter: 14,
    summarizedByModel: true,
    ...partial,
  };
}

const t = ((key: string) => key) as (key: never, params?: never) => never;

describe("buildStreamLines · contextCompacted → compact activity row", () => {
  it("maps a contextCompacted item to one compact line with before/after tokens", () => {
    const lines = buildStreamLines([compact({})], 0, null, t as never, t as never);
    const row = lines.find((l) => l.kind === "compact");
    expect(row).toEqual({
      key: "cmp-1",
      kind: "compact",
      beforeTokens: 197_432,
      afterTokens: 62_101,
    });
  });

  it("keeps the item id as a stable line key", () => {
    const lines = buildStreamLines([compact({ id: "cmp-9" })], 0, null, t as never, t as never);
    const row = lines.find((l) => l.kind === "compact");
    expect(row && "key" in row && row.key).toBe("cmp-9");
  });

  it("emits nothing for runs without compaction", () => {
    const lines = buildStreamLines([], 0, null, t as never, t as never);
    expect(lines.some((l) => l.kind === "compact")).toBe(false);
  });

  it("carries image degradation counts and recoverable paths onto the row", () => {
    // 图片降级必须在流上可见：否则用户只会在几轮之后发现「AI 突然看不到图了」。
    const lines = buildStreamLines(
      [
        compact({
          strippedImages: 3,
          downsampledImages: 1,
          omittedImagePaths: [".laji/media/assets/aa.png", ".laji/paste/bb.png"],
        }),
      ],
      0,
      null,
      t as never,
      t as never,
    );
    const row = lines.find((l) => l.kind === "compact");
    expect(row).toMatchObject({
      strippedImages: 3,
      downsampledImages: 1,
      omittedImagePaths: [".laji/media/assets/aa.png", ".laji/paste/bb.png"],
    });
  });
});
