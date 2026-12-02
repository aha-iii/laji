/* 从 fiber 拿运行中 StreamLineBody / Feed 的函数源码，确认编译进浏览器的版本含哪些分支。 */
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
    function findFiber(el) {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      return key ? el[key] : null;
    }
    const bundle = document.querySelector(".todo-step-bundle");
    let f = bundle ? findFiber(bundle) : null;
    const out = {};
    let hops = 0;
    while (f && hops < 150) {
      const name = (f.type && typeof f.type === "function" && f.type.name) || "";
      if (name === "StreamLineBody" && !out.body) {
        const src = f.type.toString();
        out.body = {
          hasAnchorBranch: src.includes("todo-panel-anchor"),
          hasRenderOnce: src.includes("renderTodoPanelOnce") || src.includes("TodoPanel"),
          len: src.length,
          snippet: src.slice(0, 400),
        };
      }
      if (name === "ActivityStreamFeed" && !out.feed) {
        const src = f.type.toString();
        out.feed = {
          hasSuppress: src.includes("shouldSuppressTodoPanelAnchor"),
          hasAnchorMemo: src.includes("anchored:"),
          len: src.length,
        };
      }
      if (out.body && out.feed) break;
      f = f.return; hops += 1;
    }
    // 模块 URL：从 vite 的 import 图找。检查 performance entries 或直接 fetch 自身。
    return out;
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
