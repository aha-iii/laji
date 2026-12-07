import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { V8SplitPreview } from "../src/renderer/studio/v8/StudioV8SplitPreview";
import type { ShotSeed } from "../src/renderer/studio/v8/scriptOps";

const SEEDS: readonly ShotSeed[] = [
  { brief: "场 1 外景·街道·夜 · 雨大得看不见路。", scene: "场 1 外景·街道·夜", dur: 2 },
  {
    brief: "场 1 外景·街道·夜 · 林晚（自语）说话",
    line: "我妈死了十年了。",
    who: "林晚",
    scene: "场 1 外景·街道·夜",
    dur: 2,
  },
  { brief: "场 2 内景·家里·夜 · 桌上一碗面，还冒着热气。", scene: "场 2 内景·家里·夜", dur: 5 },
];

const html = (seeds: readonly ShotSeed[]) =>
  renderToStaticMarkup(
    createElement(V8SplitPreview, { seeds, onClose: () => {}, onApply: () => {} }),
  );

describe("拆镜预览", () => {
  it("给出总镜数与总时长，按钮上写明会拆成几镜", () => {
    const out = html(SEEDS);
    expect(out).toContain("拆镜预览");
    expect(out).toContain("3 镜 · 9 秒");
    expect(out).toContain("已选 3 镜 · 9 秒");
    expect(out).toContain("拆成 3 镜");
  });

  it("场次单独成行，画面描述不再重复场次前缀", () => {
    const out = html(SEEDS);
    expect(out.match(/v8-sp-scene/g)?.length).toBe(2);
    expect(out).toContain(">场 1 外景·街道·夜<");
    expect(out).not.toContain("场 1 外景·街道·夜 · 雨大得看不见路");
  });

  it("台词带说话人，镜头号与时长逐条给出", () => {
    const out = html(SEEDS);
    expect(out).toContain("林晚：「我妈死了十年了。」");
    expect(out).toContain("#01");
    expect(out).toContain("#03");
    expect(out).toContain(">2s<");
    expect(out).toContain(">5s<");
  });

  it("一镜都没有时不允许确认", () => {
    const out = html([]);
    expect(out).toContain("已选 0 镜 · 0 秒");
    expect(out).toContain("disabled");
  });

  it("点行不会把未勾选的镜头传给上层", () => {
    const onApply = vi.fn();
    renderToStaticMarkup(
      createElement(V8SplitPreview, { seeds: SEEDS, onClose: () => {}, onApply }),
    );
    expect(onApply).not.toHaveBeenCalled();
  });
});
