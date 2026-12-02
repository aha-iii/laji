const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  const info = await page.evaluate(async () => {
    const convUrl = "http://127.0.0.1:5174/@fs/D:/workspace/waf/Nerve-agent/Laji/packages/laji-ui/src/components/Conversation.tsx";
    const convSrc = await fetch(convUrl).then((r) => r.text());
    // Feed 的真实 URL：从 Conversation 源码里找 import
    const feedImport = convSrc.match(/import\s*{[^}]*}\s*from\s*"([^"]*ActivityStreamFeed[^"]*)"/);
    const linesImport = convSrc.match(/from\s*"([^"]*activity-stream[^"]*)"/);
    const feedUrl = feedImport ? new URL(feedImport[1], convUrl).href : null;
    const feedSrc = feedUrl ? await fetch(feedUrl).then((r) => r.text()) : null;
    return {
      convHasFallback: convSrc.includes("showTodoFallback"),
      convHasAnchorSource: convSrc.includes("todoPanelAnchorSource"),
      feedUrl,
      feedHasAnchorBranch: feedSrc ? feedSrc.includes("todo-panel-anchor") : null,
      feedHasOnce: feedSrc ? feedSrc.includes("todos.length === 0") : null,
      feedLen: feedSrc ? feedSrc.length : 0,
    };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
