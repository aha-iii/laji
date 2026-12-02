import { describe, expect, it } from "vitest";

import { parseWebFetchExcerpt, parseWebSearchOutput } from "../src/share/stream-tool-labels";

describe("parseWebSearchOutput", () => {
  it("parses numbered title / URL / snippet blocks", () => {
    const raw = `# Web search: 杭州天气

1. **杭州天气预报 - 中国天气网**
   URL: https://www.weather.com.cn/weather/101210101.shtml
   杭州今日晴，最高28度

2. **Hangzhou - AccuWeather**
   URL: https://www.accuweather.com/hangzhou
   Local weather forecast`;

    expect(parseWebSearchOutput(raw)).toEqual([
      {
        title: "杭州天气预报 - 中国天气网",
        url: "https://www.weather.com.cn/weather/101210101.shtml",
        snippet: "杭州今日晴，最高28度",
      },
      {
        title: "Hangzhou - AccuWeather",
        url: "https://www.accuweather.com/hangzhou",
        snippet: "Local weather forecast",
      },
    ]);
  });

  it("returns empty for blank or unparseable output", () => {
    expect(parseWebSearchOutput("")).toEqual([]);
    expect(parseWebSearchOutput("error: rate limited")).toEqual([]);
  });
});

describe("parseWebFetchExcerpt", () => {
  it("strips fetched header and collapses whitespace", () => {
    const raw = `# Fetched: https://example.com/page

杭州  今天  晴
最高 28°C`;
    expect(parseWebFetchExcerpt(raw, 200)).toBe("杭州 今天 晴 最高 28°C");
  });
});
