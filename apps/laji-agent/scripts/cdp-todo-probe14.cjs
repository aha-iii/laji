const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().includes("5174")) page = p;
  if (!page) { console.log(JSON.stringify({ noPage: true })); await browser.close(); return; }
  const info = await page.evaluate(() => {
    const runs = [...document.querySelectorAll(".run")];
    return runs.map((r) => {
      const cls = String(r.className);
      const key = Object.keys(r).find((k) => k.startsWith("__reactFiber$"));
      let f = key ? r[key] : null;
      // 找到 runId
      const rid = r.getAttribute("data-run-id");
      // 找 run 内的 Feed
      let feedProps = null;
      const scan = (el, depth) => {
        if (feedProps || depth > 40) return;
        const k2 = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
        if (k2) {
          let g = el[k2]; let hops = 0;
          while (g && hops < 80) {
            if (g.type && typeof g.type === "function" && g.type.name === "ActivityStreamFeed") {
              const p = g.memoizedProps || {};
              feedProps = {
                runId: p.runId,
                itemsLen: Array.isArray(p.items) ? p.items.length : null,
                runTodosLen: Array.isArray(p.runTodos) ? p.runTodos.length : null,
                hasTodoItems: (p.items || []).filter((i) => i.kind === "todoStarted" || i.toolName === "builtin:update_todos").length,
                terminal: p.terminal,
                live: p.live,
                hidden: r.offsetParent === null,
                rect: (() => { const b = r.getBoundingClientRect(); return { h: Math.round(b.height), w: Math.round(b.width), top: Math.round(b.top) }; })(),
              };
              return;
            }
            g = g.return; hops++;
          }
        }
        for (const c of el.children) scan(c, depth + 1);
      };
      scan(r, 0);
      return { rid, cls: cls.slice(0, 80), feedProps };
    });
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
