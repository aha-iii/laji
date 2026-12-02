const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  const info = await page.evaluate(async () => {
    const urls = performance.getEntriesByType("resource")
      .map((e) => e.name)
      .filter((u) => /Conversation|ActivityStreamFeed|activity-stream-lines|todo-panel-data/.test(u));
    // 抓运行中的 Feed 模块源码：fetch 它的 URL
    const feedUrl = urls.find((u) => u.includes("ActivityStreamFeed"));
    let feedHas = null;
    if (feedUrl) {
      const src = await fetch(feedUrl).then((r) => r.text());
      feedHas = {
        url: feedUrl,
        anchorBranch: src.includes("todo-panel-anchor"),
        suppressCall: src.includes("shouldSuppressTodoPanelAnchor"),
        onceFn: src.includes("todos.length === 0"),
      };
    }
    const convUrl = urls.find((u) => /Conversation/.test(u));
    let convHas = null;
    if (convUrl) {
      const src = await fetch(convUrl).then((r) => r.text());
      convHas = { url: convUrl, fallback: src.includes("showTodoFallback"), anchorSource: src.includes("todoPanelAnchorSource") };
    }
    return { urls, feedHas, convHas };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
