// 实机原型：用真实 Vite dev 服务器 + 真实 HarnessStreamRow + 真实 ui-styles.css 渲染
// 一列全类型步骤行，截 PNG。不是手搓 HTML —— 组件、图标、颜色变量都来自仓库。
//
// 用法（在 apps/laji-agent 下）：
//   node_modules/electron/dist/electron.exe ../../.laji/scratch/probe/20260102-steprows.cjs
const { BrowserWindow, app } = require("electron");
const { join } = require("node:path");
const fs = require("node:fs");

const repo = "D:/workspace/waf/Nerve-agent/Laji";
const appRoot = join(repo, "apps", "laji-agent");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const shotDir = join(repo, ".laji", "scratch", "shots");
const theme = process.env.PROBE_THEME ?? "dark";
const outName = process.env.PROBE_OUT ?? `probe-${theme}.png`;

app.commandLine.appendSwitch("force-device-scale-factor", "1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 620,
    height: 1180,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  const logs = [];
  win.webContents.on("console-message", (e) => logs.push(String(e.message ?? e)));
  await win.loadURL(devUrl);
  // 离屏窗口不会重绘，注入的浮层拍不到 —— 必須 show（inactive 不抢焦点）。
  win.showInactive();
  await wait(4000);

  const report = await win.webContents.executeJavaScript(`(async () => {
    const out = { steps: [] };
    try {
      const rm = await import("/@id/react");
      const React = rm.createElement ? rm : (rm.default ?? rm);
      const rd = await import("/@id/react-dom/client");
      const createRoot = rd.createRoot ?? rd.default?.createRoot ?? rd.default;
      const mod = await import("/@fs/${repo}/packages/laji-ui/src/components/HarnessStreamRow.tsx");
      const Row = mod.HarnessStreamRow;
      out.steps.push("modules ok");

      if ("${theme}" === "light") document.documentElement.setAttribute("data-theme", "light");

      const rows = [
        { cat: "think", tagLabel: "Think", say: "思考中…", name: "思考中…", live: true, executing: false },
        { cat: "think", tagLabel: "Think", say: "思考完成 4 秒", name: "思考完成 4 秒", live: false, executing: false },
        { cat: "explore", tagLabel: "Explore", verb: "正在探索", name: "ui-styles.css", meta: "2 个文件", live: true },
        { cat: "explore", tagLabel: "Explore", verb: "探索了", name: "2 个文件", meta: "12 步", live: false },
        { cat: "read", tagLabel: "Read", verb: "读取", name: "harness-stream-kind.ts", meta: "639 行", live: false },
        { cat: "search", tagLabel: "Search", verb: "搜索", name: "--as-kind-", meta: "24 处", live: false },
        { cat: "skill", tagLabel: "Skill", verb: "载入技能", name: "frontend-design", live: false },
        { cat: "write", tagLabel: "Write", verb: "正在编辑", name: "ui-styles.css", path: "packages/laji-ui/src/ui-styles.css", statAdded: 212, statRemoved: 17, live: true },
        { cat: "write", tagLabel: "Write", verb: "编辑文件", name: "ui-styles.css", path: "packages/laji-ui/src/ui-styles.css", statAdded: 212, statRemoved: 17, live: false },
        { cat: "shell", tagLabel: "Shell", verb: "正在运行", name: "npm run build:ui", live: true },
        { cat: "shell", tagLabel: "Shell", verb: "运行", name: "npm run build:ui", meta: "成功 · 18s", metaTone: "ok", live: false },
        { cat: "tool", tagLabel: "Tool", verb: "调用", name: "apply_patch", meta: "0.08s", live: false },
        { cat: "mcp", tagLabel: "MCP", verb: "调用", name: "pet-hands.look", meta: "0.3s", live: false },
        { cat: "mode", tagLabel: "Mode", verb: "切到", name: "Plan 模式", live: false },
        { cat: "todos", tagLabel: "Todos", verb: "待办", name: "2/4 改行文案", meta: "进行中", live: true, executing: false },
        { cat: "questions", tagLabel: "Questions", verb: "询问", name: "收口条该写什么", meta: "18s", live: true, executing: false },
        { cat: "plan", tagLabel: "Plan", verb: "规划了", name: "3 个阶段", live: false },
        { cat: "next", tagLabel: "Next", verb: "下一步", name: "接 Think 与 Write", live: false },
        { cat: "subagents", tagLabel: "Subagent", verb: "分派了", name: "verifier", meta: "2/2 · 1m12s", live: false },
        { cat: "wait", tagLabel: "Wait", verb: "等待", name: "verifier 回复", meta: "42s", live: true },
        { cat: "compact", tagLabel: "Compact", verb: "压缩上下文", name: "182k → 64k", live: false },
        { cat: "pause", tagLabel: "Pause", verb: "已暂停", name: "等你回来", live: false, executing: false },
        { cat: "files", tagLabel: "Files", verb: "改动了", name: "5 个文件", statAdded: 284, statRemoved: 17, live: false },
        { cat: "memory", tagLabel: "Memory", verb: "记住了", name: "行只写一句人话", live: false },
        { cat: "error", tagLabel: "Error", verb: "运行失败", name: "TSError 1 个", meta: "E_TS2339", metaTone: "denied", live: false, failed: true },
        { cat: "note", tagLabel: "Note", verb: "备注", name: "行高保持 26px", live: false },
      ];

      const mount = document.createElement("div");
      mount.className = "activity-stream";
      mount.id = "probe-mount";
      mount.style.cssText = [
        "position:fixed",
        "inset:0",
        "z-index:2147483600",
        "overflow:auto",
        "padding:22px 26px",
        "background:var(--laji-background,#0c0c0f)",
        "color:var(--laji-foreground,#eee)",
      ].join(";");
      document.documentElement.appendChild(mount);

      createRoot(mount).render(
        React.createElement(React.Fragment, null,
          rows.map((m, i) => React.createElement(Row, { key: i, model: m, failed: m.failed, onOpenPath: () => {}, onPathContextMenu: () => {} })),
        ),
      );
      await new Promise((r) => setTimeout(r, 900));
      out.rows = mount.querySelectorAll(".harness-stream-row").length;
      out.saySample = Array.from(mount.querySelectorAll(".harness-stream-row")).slice(0, 4).map((r) => r.innerText.replace(/\\n/g, "|"));
    } catch (e) {
      out.error = String(e && e.stack || e);
    }
    return out;
  })()`);

  console.log(JSON.stringify(report, null, 2));
  const errs = logs.filter((l) => /error|Error/.test(l)).slice(-8);
  if (errs.length) console.log("--- console ---\n" + errs.join("\n"));

  const img = await win.capturePage({ x: 0, y: 0, width: 620, height: 1180 });
  fs.mkdirSync(shotDir, { recursive: true });
  fs.writeFileSync(join(shotDir, outName), img.toPNG());
  console.log("saved " + join(shotDir, outName));
  app.quit();
});
