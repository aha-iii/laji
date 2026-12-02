/* 连运行中的 Laji renderer，dump todos 相关 DOM 与组件状态。诊断脚本，不属于产品代码。 */
const { chromium } = require("playwright-core");

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  const contexts = browser.contexts();
  let page = null;
  for (const ctx of contexts) {
    for (const p of ctx.pages()) {
      if (p.url().includes("5174")) { page = p; break; }
    }
    if (page) break;
  }
  if (!page) {
    console.log("pages:", contexts.flatMap((c) => c.pages().map((p) => p.url())));
    process.exit(1);
  }
  console.log("url:", page.url());

  const info = await page.evaluate(() => {
    const q = (s) => document.querySelectorAll(s).length;
    return {
      todoAnchors: q(".activity-stream-todo-panel"),
      todoHarness: q(".todos-harness-block"),
      todoBundles: q(".todo-step-bundle"),
      todoStartedRows: q(".todo-step-bundle, [class*=todo]"),
      anyTodoClasses: Array.from(document.querySelectorAll("[class*=todo]")).slice(0, 12).map((el) => el.className),
      streamRows: q(".activity-stream > *"),
      bodyHasTaskWord: document.body.innerText.includes("任务") || document.body.innerText.includes("待办"),
    };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
