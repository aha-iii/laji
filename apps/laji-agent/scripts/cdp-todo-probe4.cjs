/* 抓 ActivityStreamFeed fiber 的全部 props 键值摘要。 */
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
    let f = (function findFiber(el) {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      return key ? el[key] : null;
    })(bundle);
    let hops = 0;
    while (f && hops < 120) {
      if (f.type && f.type.name === "ActivityStreamFeed") {
        const p = f.memoizedProps;
        const keys = {};
        for (const [k, v] of Object.entries(p)) {
          if (v === undefined || v === null) { keys[k] = v; continue; }
          if (Array.isArray(v)) keys[k] = `arr(${v.length})`;
          else if (typeof v === "object") keys[k] = JSON.stringify(v).slice(0, 120);
          else if (typeof v === "function") keys[k] = "fn";
          else keys[k] = v;
        }
        return keys;
      }
      f = f.return; hops += 1;
    }
    return { notFound: true };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
