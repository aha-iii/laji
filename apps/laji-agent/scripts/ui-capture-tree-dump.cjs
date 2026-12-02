const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const appRoot = resolve(__dirname, "..");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1560, height: 940, show: false, webPreferences: { preload: join(appRoot, "scripts/ui-capture/preload.cjs"), contextIsolation: true, sandbox: false, nodeIntegration: false } });
  const errors = [];
  win.webContents.on("console-message", (e) => errors.push(`${e.level ?? ""}: ${e.message ?? e}`));
  await win.loadURL("http://127.0.0.1:5174/");
  await wait(5000);
  const info = await win.webContents.executeJavaScript(`(() => {
    const root = document.getElementById("root");
    return {
      title: document.title,
      lang: document.documentElement.lang,
      rootChildren: root ? root.children.length : -1,
      bodySnippet: document.body.innerHTML.slice(0, 600),
      stripBtns: document.querySelectorAll(".nd-strip-btn").length,
      dataTips: [...document.querySelectorAll("[data-tip]")].map((b) => b.dataset.tip).slice(0, 30),
    };
  })()`).catch((e) => ({ execErr: String(e) }));
  win.show();
  await wait(400);
  const img = await win.webContents.capturePage();
  mkdirSync("D:/workspace/waf/.workbuddy/scratch/tree-click-probe", { recursive: true });
  writeFileSync("D:/workspace/waf/.workbuddy/scratch/tree-click-probe/dump.png", img.toPNG());
  process.stdout.write(JSON.stringify({ info, errors: errors.slice(0, 10) }, null, 1) + "\n");
  app.exit(0);
});
