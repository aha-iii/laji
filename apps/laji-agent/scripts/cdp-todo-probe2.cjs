/* 深挖：todo-step-bundle 的兄弟节点、父容器结构与计算样式。 */
const { chromium } = require("playwright-core");

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      if (p.url().includes("5174")) { page = p; break; }
    }
    if (page) break;
  }
  const info = await page.evaluate(() => {
    const bundle = document.querySelector(".todo-step-bundle");
    if (!bundle) return { noBundle: true };
    const parent = bundle.parentElement;
    const siblings = Array.from(parent.children).map((el) => ({
      cls: (el.className || "").toString().slice(0, 60),
      tag: el.tagName,
      text: (el.textContent || "").slice(0, 40),
    }));
    // 全文档找 activity-stream-todo-panel 与 todos-harness 任何痕迹
    const anyPanel = document.querySelectorAll(".activity-stream-todo-panel, .todos-harness-block").length;
    // 检查 bundle 内部是否嵌了 panel
    const innerPanel = bundle.querySelectorAll(".activity-stream-todo-panel, .todos-harness-block").length;
    return { siblings, anyPanel, innerPanel, parentCls: parent.className };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
