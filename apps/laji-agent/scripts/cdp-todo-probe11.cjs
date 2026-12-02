const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  const info = await page.evaluate(() => {
    const candidates = [];
    const scan = (el, depth) => {
      if (depth > 40 || candidates.length > 4) return;
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      if (key) {
        let f = el[key]; let hops = 0;
        while (f && hops < 80) {
          if (f.type && typeof f.type === "function" && f.type.name === "ActivityStreamFeed") { candidates.push(f); break; }
          f = f.return; hops++;
        }
      }
      for (const c of el.children) scan(c, depth + 1);
    };
    scan(document.body, 0);
    if (candidates.length === 0) return { noFeed: true };
    // 每个 Feed 实例都看
    const results = candidates.map((f, fi) => {
      let h = f.memoizedState; let idx = 0;
      while (h && idx < 80) {
        if (h.memoizedState && Array.isArray(h.memoizedState) && h.memoizedState.length === 2 && Array.isArray(h.memoizedState[1]) && h.memoizedState[1].length === 14) {
          const pieces = h.memoizedState[0];
          const seq = pieces.map((p, i) => {
            const line = p && p.kind === "block" ? p.block.line : null;
            if (line) return `${i}:${line.kind}${line.kind === "todo-panel-anchor" ? "<<<" : ""}`;
            return `${i}:${p && p.kind}`;
          });
          return { feed: fi, total: pieces.length, seq };
        }
        h = h.next; idx++;
      }
      return { feed: fi, noPieces: true };
    });
    return results;
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
