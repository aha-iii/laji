import { describe, expect, it } from "vitest";

import { parseOpenIntent } from "../src/main/open-intent";

describe("parseOpenIntent", () => {
  it("recognizes the three phrasings the pet understands", () => {
    expect(parseOpenIntent("打开豆包")).toBe("豆包");
    expect(parseOpenIntent("帮我开一下 Chrome")).toBe("Chrome");
    expect(parseOpenIntent("把微信打开")).toBe("微信");
  });

  it("strips politeness and trailing particles", () => {
    expect(parseOpenIntent("帮我打开一下网易云音乐吧")).toBe("网易云音乐");
    expect(parseOpenIntent("请打开 计算器。")).toBe("计算器");
  });

  it("does not act on questions", () => {
    // 「吗」翻案，疑问词在动词前后都算在问。
    expect(parseOpenIntent("打开豆包了吗")).toBeNull();
    expect(parseOpenIntent("你能打开豆包吗")).toBeNull();
    expect(parseOpenIntent("怎么打开豆包")).toBeNull();
    expect(parseOpenIntent("能不能帮我打开豆包")).toBeNull();
  });

  it("does not act on negations", () => {
    expect(parseOpenIntent("别打开豆包")).toBeNull();
    expect(parseOpenIntent("不用打开 Chrome")).toBeNull();
  });

  it("stays out of ordinary sentences", () => {
    expect(parseOpenIntent("今天天气不错")).toBeNull();
    expect(parseOpenIntent("")).toBeNull();
    expect(parseOpenIntent("打开")).toBeNull();
    // 一句话而不是一个名字：宁可漏，不猜。
    expect(parseOpenIntent("打开豆包并帮我搜一下今天上海的天气怎么样")).toBeNull();
  });

  it("keeps the pet from opening itself", () => {
    // 「打开」自己被当成应用名时不该递归。
    expect(parseOpenIntent("打开打开")).toBeNull();
  });
});
