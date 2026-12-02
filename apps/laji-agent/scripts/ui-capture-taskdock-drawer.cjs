// Verify the dock stays pinned to the window's bottom-right corner even with
// the Git tool window (bottom drawer) open: no lift, no clipping by the strip.
// Run: env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe \
//        apps/laji-agent/scripts/ui-capture-taskdock-drawer.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/taskdock";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1280, height: 800, show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true, sandbox: false, nodeIntegration: false,
    },
  });
  await win.loadURL(devUrl);
  await wait(5000);

  // Hidden-window compositor freezes CSS animations at frame 0 (opacity 0).
  // Pin entry animations to their end state; the real app runs them normally.
  await win.webContents.executeJavaScript(`(() => {
    const style = document.createElement("style");
    style.textContent = ".nd-dock-pill,.nd-dock-panel,.nd-dock-row{animation:none!important}";
    document.head.appendChild(style);
    return true;
  })()`);

  await win.webContents.executeJavaScript(`(() => {
    const style = document.createElement("style");
    style.textContent = ".nd-dock-pill,.nd-dock-panel,.nd-dock-row{animation:none!important}";
    document.head.appendChild(style);
    return true;
  })()`);

  // Open the Git tool window like ui-capture-git-tree does.
  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
  );
  await wait(500);
  await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll(".nd-strip-btn")].find((b) => (b.dataset.tip ?? "") === "Git");
    if (btn) btn.click();
    return true;
  })()`);
  for (let i = 0; i < 10; i += 1) {
    const ready = await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-drawer"))`);
    if (ready) break;
    await wait(600);
  }

  await win.webContents.executeJavaScript(`(() => {
    const a = window.__lajiTasks.beginTask("正在拉取 origin/feature/5.8-#123456…");
    a.onCancel(() => a.finish("cancelled"));
    window.__demo1 = a;
    return true;
  })()`);
  await wait(600);

  const state = await win.webContents.executeJavaScript(`(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const pill = document.querySelector(".nd-dock-pill");
    const drawer = document.querySelector(".nd-drawer");
    const strip = document.querySelector(".nd-panel-strip");
    const pr = pill?.getBoundingClientRect().toJSON() ?? null;
    return {
      vw, vh,
      pill: pr,
      drawerBottom: drawer ? Math.round(drawer.getBoundingClientRect().bottom) : null,
      stripLeft: strip ? Math.round(strip.getBoundingClientRect().left) : null,
      pillOverDrawer: pr && drawer ? pr.bottom > drawer.getBoundingClientRect().top : null,
      pillClearOfStrip: pr && strip ? pr.right <= strip.getBoundingClientRect().left : null,
    };
  })()`);
  console.log("[state]", JSON.stringify(state, null, 2));

  const image = await win.capturePage();
  writeFileSync(join(outDir, "04-with-git-drawer.png"), image.toPNG());
  console.log("[shot] 04-with-git-drawer.png");

  await wait(200);
  app.quit();
});
