/* 终极判定：在活页面里 import 管线模块，用 fiber 抓出的真实 items 复算，看锚点是否产出。 */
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
  const info = await page.evaluate(async () => {
    function findFiber(el) {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      return key ? el[key] : null;
    }
    const bundle = document.querySelector(".todo-step-bundle");
    let f = findFiber(bundle);
    let items = null, runTodos = null, hops = 0;
    while (f && hops < 120) {
      const p = f.memoizedProps;
      if (p && Array.isArray(p.items) && p.items.length > 3 && p.runTodos) {
        items = JSON.parse(JSON.stringify(p.items));
        runTodos = JSON.parse(JSON.stringify(p.runTodos));
        break;
      }
      f = f.return; hops += 1;
    }
    if (!items) return { noItems: true };

    const t = (k) => k; const tn = (k, n) => `${k}:${n}`;
    const pipe = await import("/@fs/C:/Users/EDY/AppData/Local/laji-dev/packages/laji-ui/src/activity-stream-pipeline.ts");
    const blocks = pipe.buildActivityStreamBlocks(items, Date.now(), null, t, tn, {
      omitFinalAssistant: false,
      allItems: items,
      terminal: true,
      appendOnly: false,
      flatExplore: false,
      interimOwnRow: true,
      suppressTodoPanelAnchor: false,
      todoPanelAnchor: { anchored: false },
      activeTodoId: null,
    });
    const kinds = {};
    const anchorIdx = [];
    blocks.forEach((b, i) => {
      const k = b.kind === "line" ? b.line.kind : b.kind;
      kinds[k] = (kinds[k] || 0) + 1;
      if (k === "todo-panel-anchor") anchorIdx.push(i);
    });
    // 直接调 buildStreamLines 对比
    const linesMod = await import("/@fs/C:/Users/EDY/AppData/Local/laji-dev/packages/laji-ui/src/activity-stream-lines.ts");
    const raw = linesMod.buildStreamLines(items, Date.now(), null, t, tn, { terminal: true });
    const rawKinds = {};
    raw.forEach((l) => { rawKinds[l.kind] = (rawKinds[l.kind] || 0) + 1; });
    return { itemsLen: items.length, runTodosLen: runTodos.length, blockKinds: kinds, anchorIdx, rawKinds };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
