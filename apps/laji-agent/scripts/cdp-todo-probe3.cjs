/* 从 todo-step-bundle 的 React fiber 反查运行时 props：items / runTodos / 管线输入。 */
const { chromium } = require("playwright-core");

function findFiber(el) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  return key ? el[key] : null;
}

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
    if (!bundle) return { noBundle: true };
    // 向上找带 items / runTodos props 的 fiber
    let f = findFiber(bundle);
    const found = [];
    let hops = 0;
    while (f && hops < 120) {
      const p = f.memoizedProps;
      if (p && (p.items !== undefined || p.runTodos !== undefined) && p.items && p.items.length > 3) {
        const kinds = {};
        for (const it of p.items) kinds[it.kind] = (kinds[it.kind] || 0) + 1;
        const todoTools = (p.items || []).filter(
          (it) => it.kind === "tool" && it.toolName === "builtin:update_todos",
        ).map((it) => ({ state: it.state, args: (it.argumentsJson || "").slice(0, 80) }));
        found.push({
          hops,
          comp: f.type && (f.type.name || "anon"),
          itemsLen: p.items.length,
          kinds,
          runTodos: p.runTodos ? p.runTodos.length : undefined,
          todoTools,
          hasTodoStarted: (p.items || []).some((it) => it.kind === "todoStarted"),
        });
        if (found.length >= 3) break;
      }
      f = f.return;
      hops += 1;
    }
    return { found };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
