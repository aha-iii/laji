const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  const pages = [];
  for (const ctx of browser.contexts()) for (const p of ctx.pages()) pages.push(p);
  for (const page of pages) {
    if (!page.url().includes("5174")) continue;
    const info = await page.evaluate(() => {
      const out = { url: location.href };
      // 所有对话/会话容器
      const convs = [...document.querySelectorAll("[data-run-id], .nd-conversation, .conversation, .run-block")];
      out.convNodes = convs.map((n) => ({ cls: n.className && String(n.className).slice(0, 60), rid: n.getAttribute("data-run-id") }));
      // 找所有 ActivityStreamFeed 实例（可能多个 Feed，一个是空/草稿）
      const feeds = [];
      const scan = (el, depth) => {
        if (depth > 40) return;
        const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
        if (key) {
          let f = el[key]; let hops = 0;
          while (f && hops < 80) {
            if (f.type && typeof f.type === "function" && f.type.name === "ActivityStreamFeed") { feeds.push(f); break; }
            f = f.return; hops++;
          }
        }
        for (const c of el.children) scan(c, depth + 1);
      };
      scan(document.body, 0);
      out.feeds = feeds.map((f) => {
        const p = f.memoizedProps || {};
        const domNode = (() => {
          // 找对应 DOM：向下找第一个 host div.activity-stream
          let n = f; let d = 0;
          while (n && d < 60) {
            if (n.stateNode && n.stateNode instanceof HTMLElement) return n.stateNode.className;
            n = n.child; d++;
          }
          return null;
        })();
        return {
          runId: p.runId,
          itemsLen: Array.isArray(p.items) ? p.items.length : null,
          runTodosLen: Array.isArray(p.runTodos) ? p.runTodos.length : null,
          terminal: p.terminal,
          live: p.live,
          domCls: domNode,
          detail: (p.items || []).filter((i) => i.toolName === "builtin:update_todos" || i.kind === "todoStarted").map((i) => ({ kind: i.kind, toolName: i.toolName, state: i.state })),
        };
      });
      return out;
    });
    console.log(JSON.stringify(info, null, 2));
  }
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
