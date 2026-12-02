const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  let page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) { if (p.url().includes("5174")) { page = p; break; } }
    if (page) break;
  }
  if (!page) { console.log(JSON.stringify({ noPage: true })); await browser.close(); return; }
  const info = await page.evaluate(() => {
    const out = {};
    // 1. 页面里有没有卡片
    out.dom = {
      todoAnchors: document.querySelectorAll(".activity-stream-todo-panel").length,
      harness: document.querySelectorAll(".todos-harness-block").length,
      bundles: document.querySelectorAll(".todo-step-bundle").length,
      feeds: document.querySelectorAll(".activity-stream").length,
    };
    // 2. 找 Feed 实例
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
    out.feedCount = candidates.length;

    // 3. 在 fiber 树里找 StreamLineBody 实例，看 line.kind 分布
    const findUp = (el, name) => {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      if (!key) return null;
      let f = el[key]; let hops = 0;
      while (f && hops < 80) {
        if (f.type && typeof f.type === "function" && f.type.name === name) return f;
        f = f.return; hops++;
      }
      return null;
    };

    // 4. 直接读 Feed 的 memoizedProps，再本地重算 streamBlocks（用真实 props）
    if (candidates.length) {
      const f = candidates[0];
      const props = f.memoizedProps || {};
      out.props = {
        keys: Object.keys(props).slice(0, 40),
        itemsLen: Array.isArray(props.items) ? props.items.length : null,
        runTodos: Array.isArray(props.runTodos) ? props.runTodos.map((x) => ({ content: x.content, status: x.status })) : null,
        hasPlanTodos: props.planTodos != null,
        planBuildTitle: props.planBuildTitle ?? null,
        terminal: props.terminal,
        runId: props.runId,
        interleaved: Array.isArray(props.timeline) ? props.timeline.length : null,
      };
    }

    // 5. 遍历整个 fiber 树，统计 StreamLineBody 收到的 line.kind
    const kinds = {};
    const walked = new Set();
    const walk = (f, depth) => {
      if (!f || depth > 200) return;
      if (f.memoizedProps && f.memoizedProps.line && typeof f.memoizedProps.line === "object") {
        const k = f.memoizedProps.line.kind;
        if (k) kinds[k] = (kinds[k] || 0) + 1;
      }
      if (f.memoizedProps && typeof f.type === "function" && f.type.name === "TodoStepBundleBlock") {
        const l = f.memoizedProps.line;
        kinds["__bundle_children_" + (l.lines ? l.lines.length : 0)] = 1;
      }
      walk(f.child, depth + 1);
      walk(f.sibling, depth);
    };
    candidates.forEach((c) => { if (!walked.has(c)) { walked.add(c); walk(c, 0); } });
    out.lineKindsInFiber = kinds;

    return out;
  });
  console.log(JSON.stringify(info, null, 2));
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
