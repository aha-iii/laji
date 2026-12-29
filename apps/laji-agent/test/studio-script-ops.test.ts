import { describe, expect, it } from "vitest";
import {
  buildOutline,
  castOf,
  parseLines,
  scriptBody,
  splitScript,
} from "../src/renderer/studio/v8/scriptOps";

const SCRIPT = `# 《测试》短剧剧本

**类型** 都市 / 亲情

## 一、人物

**林晚**　26 岁，外卖骑手。
**苏梅**　母亲。

## 二、剧本正文

### 场 1　外景·街道·夜

雨大得看不见路。

林晚把车停在骑楼下，掏出手机。

新订单弹出来：梧桐巷 17 号，502。
收件人：**苏梅**。

**林晚**（自语）我妈死了十年了。

### 场 2　内景·家里·夜

桌上一碗面，还冒着热气。

**苏梅**（录音）面里没放香菜。

**旁白**　她没吃。

---

## 三、出片顺序

| 镜号 | 时长 |
|---|---|

先跑 S03 / S08。

A 26-year-old Chinese woman in a green jacket, heavy rain, close up, handheld camera.
`;

describe("拆镜：正文提取", () => {
  it("只取「剧本正文」那一节，人物表与出片说明不算正文", () => {
    const body = scriptBody(SCRIPT);
    expect(body).toContain("雨大得看不见路");
    expect(body).toContain("场 2");
    expect(body).not.toContain("26 岁，外卖骑手");
    expect(body).not.toContain("先跑 S03");
    expect(body).not.toContain("---");
  });

  it("没有「正文」小标题时按场次密度挑，而不是把整份文档当剧本", () => {
    const body = scriptBody(SCRIPT.replace("## 二、剧本正文", "## 二、内容"));
    expect(body).toContain("雨大得看不见路");
    expect(body).not.toContain("A 26-year-old");
  });

  it("人物表只认名字，不吃描述行", () => {
    expect(castOf(SCRIPT)).toEqual(["林晚", "苏梅"]);
  });
});

describe("拆镜：行解析", () => {
  const lines = parseLines(scriptBody(SCRIPT));

  it("标题、分隔线、表格不进镜头", () => {
    const texts = lines.map((l) => l.text).join("\n");
    expect(texts).not.toContain("#");
    expect(texts).not.toContain("---");
    expect(texts).not.toContain("|");
  });

  it("`名字（动作）台词` 与旁白都认成台词", () => {
    const dialog = lines.filter((l) => l.kind === "dialog");
    expect(dialog.map((l) => l.who)).toEqual(["林晚", "苏梅", "旁白"]);
    expect(dialog[0]?.text).toBe("我妈死了十年了。");
    expect(dialog[0]?.cue).toBe("自语");
    expect(dialog[1]?.cue).toBe("录音");
  });

  it("非人名的冒号行留在画面里，不当台词", () => {
    const texts = lines.filter((l) => l.kind === "body").map((l) => l.text);
    expect(texts).toContain("收件人：苏梅。");
    expect(texts).toContain("新订单弹出来：梧桐巷 17 号，502。");
    expect(lines.some((l) => l.who === "收件人" || l.who === "备注")).toBe(false);
  });

  it("英文提示词归为 meta，不占镜头", () => {
    expect(lines.some((l) => l.kind === "meta")).toBe(false);
    const withPrompt = parseLines("A 26-year-old Chinese woman in a green jacket, heavy rain.");
    expect(withPrompt[0]?.kind).toBe("meta");
  });
});

describe("拆镜：镜头生成", () => {
  const seeds = splitScript(SCRIPT);

  it("一句动作一镜，场景前缀保留地点与时间，去掉场次编号", () => {
    expect(seeds).toHaveLength(8);
    expect(seeds[0]?.brief).toBe("外景·街道·夜 · 雨大得看不见路");
    expect(seeds[0]?.brief).toContain("雨大得看不见路");
    expect(seeds[0]?.scene).toBe("外景·街道·夜");
  });

  it("台词镜头带 line，画面描述写说话人和表演提示", () => {
    const said = seeds.filter((s) => s.line !== undefined);
    expect(said).toHaveLength(3);
    expect(said[0]?.brief).toContain("林晚（自语）");
    expect(said[0]?.dur).toBeGreaterThanOrEqual(2);
  });

  it("场景换场后，后续镜头跟着换前缀", () => {
    const hall = seeds.filter((s) => s.brief.includes("桌上一碗面"));
    expect(hall[0]?.scene).toBe("内景·家里·夜");
  });

  it("大纲按场汇总镜数", () => {
    const rows = buildOutline(SCRIPT);
    expect(rows.map((r) => r.scene.replace(/\u3000/g, " "))).toEqual([
      "场 1 外景·街道·夜",
      "场 2 内景·家里·夜",
    ]);
    expect(rows.reduce((n, r) => n + r.shots, 0)).toBe(8);
  });
});
