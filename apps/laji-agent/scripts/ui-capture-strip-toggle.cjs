// Verify the permanent right-edge activity bar:
//   panel closed → strip still docked at the window edge
//   目录 click    → tool window opens with the tree tab
//   目录 again    → tool window collapses, strip stays
//   提交 click    → bottom drawer opens; 提交 again → drawer collapses
// Loads the running Vite dev server with the stub-bridge preload.
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir =
  process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";
const settleMs = Number(process.env.NERVE_UI_SETTLE_MS ?? 4500);

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const snapshot = `(() => {
  const strip = document.querySelector("main .nd-body > .nd-panel-strip");
  const panel = document.querySelector("main .nd-body > .nd-panel");
  const drawer = document.querySelector(".nd-drawer");
  const s = strip?.getBoundingClientRect();
  return {
    strip: s ? { left: Math.round(s.left), right: Math.round(s.right), width: Math.round(s.width) } : null,
    stripButtons: [...document.querySelectorAll(".nd-panel-strip .nd-strip-btn")].map((b) => b.dataset.tip),
    active: [...document.querySelectorAll(".nd-panel-strip .nd-strip-btn.active")].map((b) => b.dataset.tip),
    panel: !!panel,
    panelTabTitle: panel ? (panel.querySelector(".nd-panel-bc-trail")?.textContent ?? "?") : null,
    drawer: !!drawer,
    viewport: window.innerWidth,
  };
})()`;

const click = (tip) => `(() => {
  const b = [...document.querySelectorAll(".nd-panel-strip .nd-strip-btn")].find(
    (x) => (x.dataset.tip ?? "") === ${JSON.stringify(tip)},
  );
  if (!b) return "no-button:" + [...document.querySelectorAll(".nd-panel-strip .nd-strip-btn")].map((x) => x.dataset.tip).join("|");
  b.click();
  return "clicked";
})()`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1560,
    height: 940,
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
  await wait(settleMs);

  const shot = async (name) => {
    const image = await win.webContents.capturePage();
    mkdirSync(outDir, { recursive: true });
    const p = join(outDir, name);
    writeFileSync(p, image.toPNG());
    return p;
  };

  const run = async (label, fn) => {
    const out = await win.webContents.executeJavaScript(fn);
    await wait(650);
    return `${label}: ${JSON.stringify(out)} → ${JSON.stringify(await win.webContents.executeJavaScript(snapshot))}`;
  };

  const lines = [];
  lines.push(await run("initial      ", `"none"`));
  const openFolder = await shot("strip-0-closed.png");
  lines.push(await run("click 目录   ", click("目录")));
  const opened = await shot("strip-1-tree-open.png");
  lines.push(await run("click 目录   ", click("目录")));
  const closedAgain = await shot("strip-2-tree-closed.png");
  lines.push(await run("click 提交   ", click("提交")));
  const drawerOpen = await shot("strip-3-drawer-open.png");
  lines.push(await run("click 提交   ", click("提交")));
  lines.push(await run("click 终端   ", click("终端")));
  const term = await shot("strip-4-terminal.png");

  // ✕ hides the whole bar; the View menu toggle brings it back.
  lines.push(await run("click 隐藏栏 ", click("隐藏活动栏")));
  const hidden = await shot("strip-5-bar-hidden.png");
  const viaMenu = await win.webContents.executeJavaScript(`(() => {
    const view = [...document.querySelectorAll(".nd-menu-trigger")].find(
      (b) => (b.textContent ?? "").trim() === "视图",
    );
    if (!view) return "no-view-menu";
    view.click();
    return "opened";
  })()`);
  await wait(350);
  const menuClick = await win.webContents.executeJavaScript(`(() => {
    const item = [...document.querySelectorAll(".nd-menu-item")].find(
      (b) => (b.textContent ?? "").includes("工具活动栏"),
    );
    if (!item) return "no-item:" + [...document.querySelectorAll(".nd-menu-item")].map((b) => b.textContent.trim()).join("|");
    item.click();
    return "clicked";
  })()`);
  await wait(650);
  lines.push(await run(`menu(${viaMenu}/${menuClick})`, `"toggled"`));
  const restored = await shot("strip-6-bar-restored.png");

  process.stdout.write(
    [
      ...lines,
      `shots=${[openFolder, opened, closedAgain, drawerOpen, term, hidden, restored].join(",")}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 8), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
