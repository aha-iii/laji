// Screenshot the bottom-right task dock on the LIVE dev server.
// Drives the store through the dev-only `window.__lajiTasks` handle (no remote
// needed) and asserts the dock is an overlay: the body rect must not move.
// Run: env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe \
//        apps/laji-agent/scripts/ui-capture-taskdock.cjs
const { BrowserWindow, app } = require("electron");
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/taskdock";
mkdirSync(outDir, { recursive: true });
// GUI-subsystem stdout is unreliable on Windows consoles; run.log is the source
// of truth (console.log stays for interactive runs).
const logFile = join(outDir, "run.log");
function log(msg) {
  appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
  console.log(msg);
}

app.commandLine.appendSwitch("force-device-scale-factor", "1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function shoot(win, name) {
  // Hidden windows hand back a STALE frame if capturePage races the compositor;
  // invalidate first so the PNG matches the DOM the assertions just read.
  win.webContents.invalidate();
  await wait(450);
  const image = await win.capturePage();
  const file = join(outDir, `${name}.png`);
  writeFileSync(file, image.toPNG());
  log(`[shot] ${file}`);
}

app.whenReady().then(async () => {
  log("[boot] whenReady");
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      backgroundThrottling: false,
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
  log("[boot] page loaded");

  // Hidden windows get their CSS animations frozen at the first frame by the
  // compositor, which would make the dock look ghosted in captures. Pin the
  // entry animations to their end state — the real app runs them normally.
  await win.webContents.executeJavaScript(`(() => {
    const style = document.createElement("style");
    style.textContent = ".nd-dock-pill,.nd-dock-panel,.nd-dock-row{animation:none!important}";
    document.head.appendChild(style);
    return true;
  })()`);

  const before = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector(".nd-shell") || document.body;
    const r = body.getBoundingClientRect();
    return { top: Math.round(r.top), height: Math.round(r.height) };
  })()`);

  const hook = await win.webContents.executeJavaScript(`typeof window.__lajiTasks`);
  log("[hook] " + hook);

  await win.webContents.executeJavaScript(`(() => {
    const api = window.__lajiTasks;
    if (!api) return false;
    const a = api.beginTask("正在推送 3 个提交…");
    a.onCancel(() => a.finish("cancelled"));
    window.__demo1 = a;
    return true;
  })()`);
  await wait(500);
  await shoot(win, "01-first-task-panel");

  await win.webContents.executeJavaScript(`(() => {
    const b = window.__lajiTasks.beginTask("正在拉取 origin/dev…");
    b.onCancel(() => b.finish("cancelled"));
    window.__demo2 = b;
    const c = window.__lajiTasks.beginTask("正在提交 12 个文件…");
    c.onCancel(() => c.finish("cancelled"));
    window.__demo3 = c;
    return true;
  })()`);
  await wait(700);
  await shoot(win, "02-three-tasks");

  await win.webContents.executeJavaScript(`(() => {
    window.__demo1.finish("done");
    window.__demo2.finish("failed", "fatal: unable to access 'https://git.recloud.com.cn/…': 502");
    return true;
  })()`);
  await wait(250);
  await shoot(win, "03-mixed-states");

  // 04: a queued task — running, but honest about why its bar is not moving.
  await win.webContents.executeJavaScript(`(() => {
    const d = window.__lajiTasks.beginTask("正在检出 feature/x…");
    d.onCancel(() => d.finish("cancelled"));
    d.setDetail("排队中·等待前一个操作");
    window.__demo4 = d;
    return true;
  })()`);
  // The panel is component state; a synthetic click races nothing, but retry
  // until it really opened so the capture always shows the rows.
  for (let i = 0; i < 4; i += 1) {
    const opened = await win.webContents.executeJavaScript(`(() => {
      const panel = document.querySelector(".nd-dock-panel");
      if (panel) return true;
      document.querySelector(".nd-dock-pill")?.click();
      return false;
    })()`);
    if (opened) break;
    await wait(250);
  }
  await wait(300);
  await shoot(win, "04-queued-row");
  const queuedProbe = await win.webContents.executeJavaScript(`(() => {
    const panel = document.querySelector(".nd-dock-panel");
    return {
      panelVisible: Boolean(panel),
      count: panel ? panel.querySelector(".nd-dock-head span")?.textContent : null,
      labels: [...document.querySelectorAll(".nd-dock-row-label")].map((n) => n.textContent),
      notes: [...document.querySelectorAll(".nd-dock-row-note")].map((n) => n.textContent),
    };
  })()`);
  log("[queued] " + JSON.stringify(queuedProbe));

  // 04b: panel and pill must be mutually exclusive (user: 同一时间只能显示一个).
  // Panel open → pill gone; click the head ✕ → pill back, panel gone.
  const exclusive = await win.webContents.executeJavaScript(`(() => ({
    panelOpen: Boolean(document.querySelector(".nd-dock-panel")),
    pillWhileOpen: Boolean(document.querySelector(".nd-dock-pill")),
  }))()`);
  await win.webContents.executeJavaScript(`document.querySelector(".nd-dock-close")?.click(); true`);
  await wait(300);
  const collapsed = await win.webContents.executeJavaScript(`(() => ({
    panel: Boolean(document.querySelector(".nd-dock-panel")),
    pill: Boolean(document.querySelector(".nd-dock-pill")),
    pillText: document.querySelector(".nd-dock-text")?.textContent ?? null,
  }))()`);
  log("[exclusive] " + JSON.stringify(exclusive) + " -> after close: " + JSON.stringify(collapsed));
  await shoot(win, "04b-collapsed-pill");

  // 05: everything settled, one of them failed → the pill must NOT read "全部完成".
  await win.webContents.executeJavaScript(`(() => {
    window.__demo3.finish("failed", "error: Your local changes would be overwritten by checkout");
    window.__demo4.finish("failed", "fatal: Unable to create '.git/index.lock': File exists.");
    return true;
  })()`);
  await wait(300);
  await shoot(win, "05-failed-pill");

  const after = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector(".nd-shell") || document.body;
    const r = body.getBoundingClientRect();
    const dock = document.querySelector(".nd-dock");
    const pill = document.querySelector(".nd-dock-pill");
    const panel = document.querySelector(".nd-dock-panel");
    return {
      body: { top: Math.round(r.top), height: Math.round(r.height) },
      dockPosition: dock ? getComputedStyle(dock).position : null,
      pillVisible: pill ? pill.getBoundingClientRect().height : 0,
      panelRows: panel ? panel.querySelectorAll(".nd-dock-row").length : 0,
      panelVisible: Boolean(panel),
      labels: [...document.querySelectorAll(".nd-dock-row-label")].map((n) => n.textContent),
      notes: [...document.querySelectorAll(".nd-dock-row-note")].map((n) => n.textContent),
      flags: [...document.querySelectorAll(".nd-dock-row-flag")].map((n) => n.textContent),
      pillText: pill ? pill.querySelector(".nd-dock-text")?.textContent : null,
      pillClass: pill ? pill.className : null,
    };
  })()`);

  log("[before] " + JSON.stringify(before));
  log("[after ] " + JSON.stringify({ body: after.body, shift: before.top - after.body.top }));
  log("[dock  ] " + JSON.stringify({
    position: after.dockPosition,
    pillHeight: after.pillVisible,
    panelVisible: after.panelVisible,
    rows: after.panelRows,
    labels: after.labels,
    notes: after.notes,
    flags: after.flags,
    pillText: after.pillText,
    pillClass: after.pillClass,
  }));
  log("[console errors] " + JSON.stringify(errors.slice(0, 5)));

  await wait(300);
  app.quit();
}).catch((err) => {
  log("[fatal] " + (err && err.stack ? err.stack : String(err)));
  app.quit();
});
