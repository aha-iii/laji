const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  const before = await page.evaluate(() => ({
    panels: document.querySelectorAll(".activity-stream-todo-panel").length,
    bundles: document.querySelectorAll(".todo-step-bundle").length,
  }));
  await page.evaluate(() => {
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(1200);
  const after = await page.evaluate(() => ({
    panels: document.querySelectorAll(".activity-stream-todo-panel").length,
    bundles: document.querySelectorAll(".todo-step-bundle").length,
  }));
  console.log(JSON.stringify({ before, after }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
