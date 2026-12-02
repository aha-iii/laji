// 终端皮肤活动流的增量渲染成本：历史轮越多，每次 reasoning delta 重排是不是越贵？
// 对比 N=4 与 N=44 两种历史长度下，追加一段推理文本的 flushSync 渲染耗时。
// 跑法：cd apps/laji-agent && env -u ELECTRON_RUN_AS_NODE ../../node_modules/electron/dist/electron.exe \
//   scripts/perf-probe-tty-stream.cjs > /tmp/tty-perf.log 2>&1
const { BrowserWindow, app } = require("electron");
const { writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/tty-perf";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1200,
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
    const ReactMod = await import("/@id/react");
    const React = ReactMod.default ?? ReactMod;
    const rdc = await import("/@id/react-dom/client");
    const createRoot = rdc.createRoot ?? rdc.default?.createRoot ?? rdc.default;
    const mod = await import("/components/terminal/TerminalStreamView.tsx");

    const tool = (id, toolName, args, output) => ({
      kind: "tool", id, callId: "c-" + id, toolName,
      argumentsJson: JSON.stringify(args), state: "ok", output, outputBytes: output.length,
      durationMs: 900, startedAtMs: Date.now() - 60000,
    });
    const outLines = (n) => Array.from({ length: n }, (_, i) => "  line " + i + " of tool output PASS").join("\\n");

    const mkItems = (r) => [
      tool("w" + r, "builtin:write_file", { path: "apps/laji-agent/test/case-" + r + ".test.ts" }, "ok"),
      { kind: "reasoning", id: "r" + r, text: "第 " + r + " 轮推理：先看现有实现，再决定改哪里。", startedAtMs: Date.now() - 50000 },
      { kind: "reasoningFinished", id: "r" + r + "f", reason: "tool_call", reasoningBytes: 300, endedAtMs: Date.now() - 49000 },
      tool("s" + r, "builtin:run_terminal", { command: "npx vitest run test/case-" + r + ".test.ts" }, outLines(30)),
      { kind: "assistant", id: "a" + r, text: "第 " + r + " 轮结论：测试通过，继续下一步。" },
    ];
    const mkRun = (runId, items, status) => ({
      runId, status, prompt: "第 " + runId + " 轮的需求描述，稍微长一点的句子。", items,
      metrics: { inputTokens: 21000, outputTokens: 900, toolCalls: 2, wallMs: 12000, costUsdMicros: 0, cacheReadTokens: 4000, cached: false, profile: "deepseek", modelCalls: 2 },
      error: null, lastSeq: items.length, endedAtMs: null, streamError: null,
      contextBreakdown: null, queryRefined: null, lastCompaction: null, changes: null, restored: null,
      todos: [], createdAtMs: Date.now() - 600000, parentRunId: null, subagent: false,
    });

    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:99999;background:#0b0f0d";
    document.body.appendChild(host);

    const props = {
      onSend: async () => true, onApprove: async () => {}, onDecideQuestions: async () => {},
      onDecidePlan: async () => {}, onDecideModeSwitch: async () => {}, onOpenFile: () => {}, onOpenSubagentRun: () => {},
    };

    const measure = async (historyRuns) => {
      const runs = [];
      for (let i = 0; i < historyRuns - 1; i += 1) runs.push(mkRun("h" + i, mkItems(i), "completed"));
      let liveItems = [{ kind: "reasoning", id: "live", text: "", startedAtMs: Date.now() - 1000 }];
      runs.push(mkRun("live", liveItems, "executing"));

      const mount = document.createElement("div");
      mount.style.cssText = "height:100vh;overflow:auto";
      host.appendChild(mount);
      const root = createRoot(mount);
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      const view = (rs) => React.createElement(mod.TerminalStreamView, { ...props, chat: { conversation: { runs: rs }, mode: "agent", modelId: "deepseek" }, selectedSessionRootRunId: "live" });
      const t0 = performance.now();
      root.render(view(runs));
      await frame();
      await frame();
      const mountMs = performance.now() - t0;

      const samples = [];
      let text = "";
      for (let i = 0; i < 20; i += 1) {
        text += "推理增量 " + i + "：再确认一下测试覆盖。";
        const nextItems = [{ kind: "reasoning", id: "live", text, startedAtMs: Date.now() - 1000 }];
        const nextRun = { ...runs[runs.length - 1], items: nextItems };
        const nextRuns = [...runs.slice(0, -1), nextRun];
        const s = performance.now();
        root.render(view(nextRuns));
        await frame();
        samples.push(performance.now() - s);
        runs[runs.length - 1] = nextRun;
      }
      const nodes = mount.querySelectorAll("*").length;
      root.unmount();
      mount.remove();
      const sorted = [...samples].sort((a, b) => a - b);
      return {
        historyRuns,
        mountMs: +mountMs.toFixed(1),
        deltaMedianMs: +sorted[Math.floor(sorted.length / 2)].toFixed(1),
        deltaMaxMs: +sorted[sorted.length - 1].toFixed(1),
        domNodes: nodes,
      };
    };

    const small = await measure(4);
    const big = await measure(44);
    return { small, big };
  })()`);

  await wait(300);
  writeFileSync(join(outDir, "report.json"), JSON.stringify({ out, errors }, null, 2));
  console.log(JSON.stringify({ out, errors }, null, 2));
  app.exit(0);
}).catch((e) => {
  console.error("PROBE FAILED", e);
  app.exit(1);
});
