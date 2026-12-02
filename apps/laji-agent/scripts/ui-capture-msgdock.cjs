// 临时验证：把 ApprovalDock 用假待办挂进真实 dev 渲染进程，拍「球 / 胶囊 / 面板」三态。
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/msgdock";
const REPO = "D:/workspace/waf/Nerve-agent/Laji";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });
  const errors = [];
  win.webContents.on("console-message", (e) => {
    const level = typeof e === "object" && e !== null && "level" in e ? e.level : "";
    if (level === "error" || level === 3) errors.push(String(e.message ?? e));
  });

  await win.loadURL(devUrl);
  await wait(5000);

  const shot = async (name) => {
    await wait(500);
    const img = await win.webContents.capturePage();
    writeFileSync(join(outDir, `${name}.png`), img.toPNG());
  };

  await win.webContents.executeJavaScript(`(async () => {
    const ReactMod = await import("/@id/react");
    const React = ReactMod.default ?? ReactMod;
    const rdcMod = await import("/@id/react-dom/client");
    const createRoot = rdcMod.createRoot ?? rdcMod.default?.createRoot;
    const { ApprovalDock } = await import("/@fs/${REPO}/packages/laji-ui/src/components/ApprovalDock.tsx");
    const i18n = await import("/@fs/${REPO}/packages/laji-ui/src/i18n/index.ts");

    const approval = (o) => ({ kind: "approval", runId: o.runId, sessionTitle: o.sessionTitle, sessionRootRunId: o.sessionRootRunId,
      approval: { callId: o.callId, toolName: o.toolName, argumentsJson: JSON.stringify(o.args), decision: "pending",
        risk: o.risk, timeoutSecs: o.secs, reason: o.reason } });

    const items = [
      approval({ runId: "r1", callId: "c1", toolName: "builtin:write_file", risk: "high", secs: 120, reason: "requires approval to write tool",
        args: { path: "apps/laji-agent/src/renderer/App.tsx", hunks: [{}, {}] } }),
      approval({ runId: "r2", callId: "c2", sessionRootRunId: "s2", sessionTitle: "Laji/打包", toolName: "builtin:run_terminal", secs: 200,
        args: { command: "npm run build:main" } }),
      approval({ runId: "r3", callId: "c3", sessionTitle: "查文档", toolName: "mcp:recloud:look", secs: 90,
        args: { query: "最近的故障工单", entity: "new_srv_workorder" } }),
    ];

    const host = document.createElement("div");
    host.id = "probe";
    document.body.appendChild(host);
    const root = createRoot(host);
    window.__renderDock = (list) => root.render(
      React.createElement(i18n.WebviewI18nProvider, { locale: "zh-CN" },
        React.createElement(ApprovalDock, {
          items: list, onApprove() {}, onDecidePlan() {}, onDecideQuestions() {}, onDecideModeSwitch() {},
          onLocate() {}, openSignal: 0,
        }))
    );
    window.__items = items;
    window.__renderDock([items[0]]);
    return "mounted";
  })()`);

  // 1) 展开态：面板 + 单张审批卡
  await shot("01-panel");

  // 2) 收起：点面板标题栏 ✕ → 裸 logo 球
  const collapseProbe = await win.webContents.executeJavaScript(`(() => {
    const x = document.querySelector(".msg-panel-hd .approval-dock-x");
    if (!x) return "no-x";
    x.click();
    return "clicked:" + Boolean(document.querySelector(".msg-ball")) + " panel:" + Boolean(document.querySelector(".msg-panel"));
  })()`);
  console.log("collapseProbe:", collapseProbe);
  await shot("02-ball");

  // 3) 新待办到达 → 胶囊自报一句
  const pillProbe = await win.webContents.executeJavaScript(`(async () => {
    window.__renderDock(window.__items);
    await new Promise((r) => setTimeout(r, 400));
    const pill = document.querySelector(".msg-pill");
    return pill ? { text: pill.textContent, rect: pill.getBoundingClientRect().toJSON() } : null;
  })()`);
  console.log("pillProbe:", JSON.stringify(pillProbe));
  await shot("03-pill");

  // 4) 点球展开 → 三条待办
  await wait(3000);
  await win.webContents.executeJavaScript(`document.querySelector(".msg-ball")?.click(), "expanded"`);
  await shot("04-panel-3");

  const probe = await win.webContents.executeJavaScript(`(() => {
    const panel = document.querySelector(".msg-panel");
    const card = document.querySelector(".approval-dock-card");
    const ball = document.querySelector(".msg-ball");
    const svg = ball?.querySelector("svg");
    const cs = svg ? getComputedStyle(svg) : null;
    return {
      panelRect: panel ? (({x,y,width,height}) => ({x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)}))(panel.getBoundingClientRect()) : null,
      ball: ball ? { rect: (({x,y,width,height}) => ({x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)}))(ball.getBoundingClientRect()), color: cs?.color, svgW: cs?.width } : null,
      cards: document.querySelectorAll(".approval-dock-card").length,
      rows: document.querySelectorAll(".approval-dock-row").length,
      title: document.querySelector(".msg-panel-ttl")?.textContent ?? null,
      headTexts: [...document.querySelectorAll(".approval-dock-head")].map((n) => n.textContent.trim()),
    };
  })()`);

  writeFileSync(join(outDir, "probe.json"), JSON.stringify({ probe, errors }, null, 2));
  console.log(JSON.stringify({ probe, errors }, null, 2));
  app.quit();
});
