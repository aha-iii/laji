// terminal 皮肤「流尾运行中行」验证：
//   · 一轮已跑完最后一步工具、正在等模型 → 尾行应显示 `next 规划下一步…`
//   · 尾项是未收尾的 reasoning       → 尾行消失，只留 think 行（避免两个 think）
//   · 有 running 工具行              → 尾行消失（工具行自带转轮）
// 跑法（GUI 子系统不打 stdout，日志重定向）：
//   cd apps/laji-agent && env -u ELECTRON_RUN_AS_NODE ../../node_modules/electron/dist/electron.exe \
//     scripts/ui-capture-tty-live-tail.cjs > /tmp/tty-tail.log 2>&1
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/tty-live-tail";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1100,
    height: 900,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      paintWhenInitiallyHidden: true,
    },
  });
  const errors = [];
  win.webContents.on("console-message", (e) => {
    const level = typeof e === "object" && e !== null && "level" in e ? e.level : "";
    if (level === "error" || level === 3) errors.push(String(e.message ?? e));
  });

  await win.loadURL(devUrl);
  await wait(4000);

  const out = await win.webContents.executeJavaScript(`(async () => {
    document.documentElement.dataset.theme = "light";
    const ReactMod = await import("/@id/react");
    const React = ReactMod.default ?? ReactMod;
    const rdc = await import("/@id/react-dom/client");
    const createRoot = rdc.createRoot ?? rdc.default?.createRoot ?? rdc.default;
    const mod = await import("/components/terminal/TerminalStreamView.tsx");

    const tool = (id, toolName, state, extra = {}) => ({
      kind: "tool", id, callId: "c-" + id, toolName, argumentsJson: "{}",
      state, output: "", outputBytes: 0, durationMs: 1400, startedAtMs: Date.now() - 9000, ...extra,
    });
    const reasoning = (id, text) => ({ kind: "reasoning", id, text, startedAtMs: Date.now() - 1400 });
    const reasonDone = (id) => ({ kind: "reasoningFinished", id, reason: "tool_call", reasoningBytes: 900, endedAtMs: Date.now() });
    const filesChanged = { kind: "filesChanged", id: "f1", checkpointId: "cp", isSummary: true,
      files: [{ path: "apps/laji-agent/test/config-merge.test.ts", kind: "modified", addedLines: 12, removedLines: 3 }] };
    const compacted = { kind: "contextCompacted", id: "x1", beforeTokens: 169773, afterTokens: 166706,
      messagesBefore: 120, messagesAfter: 40, summarizedByModel: true };

    // 与截图同形：write → files → compact → think → shell(ok)，随后模型还没开口
    const baseItems = [
      tool("t1", "builtin:write_file", "ok", { argumentsJson: JSON.stringify({ path: "apps/laji-agent/test/config-merge.test.ts" }) }),
      filesChanged,
      compacted,
      reasoning("r1", "先 apply_patch，再跑测试…"),
      reasonDone("r1f"),
      tool("t2", "builtin:run_terminal", "ok", { argumentsJson: JSON.stringify({ command: "npx vitest run test/config-merge.test.ts" }), output: "Test Files  1 passed" }),
    ];

    const mkRun = (runId, items) => ({
      runId, status: "executing", prompt: "把 think 那行改成和默认皮肤一致", items,
      metrics: null, error: null, lastSeq: items.length, endedAtMs: null, streamError: null,
      contextBreakdown: null, queryRefined: null, lastCompaction: null, changes: null, restored: null,
      todos: [], createdAtMs: Date.now() - 20000, parentRunId: null, subagent: false,
    });

    const props = (run) => ({
      chat: { conversation: { runs: [run] }, mode: "agent", modelId: "openai_compatible/deepseek" },
      selectedSessionRootRunId: run.runId,
      onSend: async () => true,
      onApprove: async () => {},
      onDecideQuestions: async () => {},
      onDecidePlan: async () => {},
      onDecideModeSwitch: async () => {},
      onOpenFile: () => {},
      onOpenSubagentRun: () => {},
    });

    // 起步那几个不渲染成行的事件（routing / context / query refine）也得算「刚开始」
    const startNoise = [
      { kind: "intentRouted", id: "n1", requestedSurface: "code", effectiveSurface: "code", intent: "chat", tier: 1, reasons: [], suppressRepoTools: false },
      { kind: "contextBreakdown", id: "n2", requestPressureTokens: 12000, staticPrefixTokens: 9000, dynamicContextTokens: 2000, historyTokens: 1000, maxContextTokens: 128000, pressureRatio: 0.09 },
      { kind: "queryRefined", id: "n3", searchQueries: ["今天天气"], intent: "chat", byModel: true },
    ];

    const cases = [
      ["D-fresh-start", []],
      ["E-fresh-start-noise", startNoise],
      ["A-waiting-model", baseItems],
      ["B-live-think", [...baseItems, reasoning("r2", "还差断言的最后一条…")]],
      ["C-running-tool", [...baseItems, tool("t3", "builtin:run_terminal", "running", { argumentsJson: JSON.stringify({ command: "npx vitest run" }) })]],
    ];

    const host = document.createElement("div");
    // 覆盖式挂载：不动 app 自己的 root（清空 body 会把宿主 React 树打崩，截图拍到的是宿主）
    host.style.cssText =
      "position:fixed;inset:0;z-index:99999;display:flex;background:#0b0f0d;padding:8px;box-sizing:border-box";
    document.body.appendChild(host);

    const roots = [];
    for (const [name, items] of cases) {
      const cell = document.createElement("div");
      cell.dataset.workbenchSkin = "terminal";
      cell.style.cssText = "flex:1;min-width:0;border-right:1px solid #1d2b22;overflow:hidden";
      const title = document.createElement("div");
      title.textContent = name;
      title.style.cssText = "color:#8affb6;font:12px/1.6 monospace;padding:4px 8px;background:#111a15";
      const mount = document.createElement("div");
      mount.style.cssText = "height:calc(100% - 28px);overflow:auto";
      cell.appendChild(title);
      cell.appendChild(mount);
      host.appendChild(cell);
      const root = createRoot(mount);
      root.render(React.createElement(mod.TerminalStreamView, props(mkRun("run-" + name, items))));
      roots.push([name, mount]);
    }

    await new Promise((r) => setTimeout(r, 1200));
    const dump = roots.map(([name, mount]) => ({
      name,
      rows: [...mount.querySelectorAll(".tty-tr")].map((tr) => ({
        cat: tr.querySelector(".tty-tr__cat")?.textContent ?? null,
        text: tr.querySelector(".tty-tr__tx")?.textContent ?? null,
        spin: !!tr.querySelector(".tty-spin"),
      })),
    }));
    return { dump, exported: Object.keys(mod) };
  })()`);

  await wait(600);
  // 隐藏窗口的合成器可能不出新帧：显式亮一帧再抓（不抢焦点）
  win.showInactive();
  await wait(900);
  win.webContents.invalidate();
  await wait(400);
  const img = await win.webContents.capturePage();
  const shot = join(outDir, "tty-live-tail.png");
  writeFileSync(shot, img.toPNG());
  writeFileSync(join(outDir, "report.json"), JSON.stringify({ out, errors, shot }, null, 2));
  console.log(JSON.stringify({ out, errors, shot }, null, 2));
  app.exit(0);
}).catch((e) => {
  console.error("PROBE FAILED", e);
  app.exit(1);
});
