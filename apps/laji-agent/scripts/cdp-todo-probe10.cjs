const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  const info = await page.evaluate(() => {
    // 找带大 items 的 Feed fiber（换会话后页面可能变了，全 DOM 找）
    const roots = document.querySelectorAll(".activity-stream, [class*=stream]");
    const candidates = [];
    const scan = (el, depth) => {
      if (depth > 40 || candidates.length > 4) return;
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      if (key) {
        let f = el[key];
        let hops = 0;
        while (f && hops < 80) {
          if (f.type && typeof f.type === "function" && f.type.name === "ActivityStreamFeed") {
            candidates.push(f);
            break;
          }
          f = f.return; hops++;
        }
      }
      for (const c of el.children) scan(c, depth + 1);
    };
    scan(document.body, 0);
    if (candidates.length === 0) return { noFeed: true };
    const f = candidates[0];
    // 遍历 hook 链找 useMemo 大数组
    const hooks = [];
    let h = f.memoizedState;
    let idx = 0;
    while (h && idx < 80) {
      if (h.memoizedState && Array.isArray(h.memoizedState)) {
        const arr = h.memoizedState;
        // useMemo 的 memoizedState 是 [value, deps]（React 内部封装）
        let value = arr, deps = null;
        if (Array.isArray(arr) && arr.length === 2 && Array.isArray(arr[1])) { value = arr[0]; deps = arr[1]; }
        if (Array.isArray(value) && value.length > 0) {
          const sample = value[0] || {};
          const kinds = {};
          for (const v of value) {
            const k = v && v.kind ? v.kind : (v && v.block ? (v.block.kind || v.block.line?.kind) : "?");
            kinds[k] = (kinds[k] || 0) + 1;
          }
          hooks.push({ idx, len: value.length, depsLen: deps ? deps.length : null, kinds });
        }
      }
      h = h.next; idx++;
    }
    return { feedRuns: candidates.length, hooks };
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
