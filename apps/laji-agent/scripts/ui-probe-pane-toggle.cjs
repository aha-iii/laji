const { BrowserWindow, app } = require("electron");
const { join, resolve } = require("node:path");
const appRoot = resolve(__dirname, "..");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const snap = `(() => ({
  strip: !!document.querySelector("main .nd-body > .nd-panel-strip"),
  panel: !!document.querySelector("main .nd-body > .nd-panel"),
}))()`;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1560, height: 940, show: false,
    webPreferences: { preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true, sandbox: false, nodeIntegration: false } });
  await win.loadURL(process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/");
  await wait(4500);
  const out = [];
  out.push("initial: " + JSON.stringify(await win.webContents.executeJavaScript(snap)));
  await win.webContents.executeJavaScript(`(() => {
    const strip = document.querySelector("main .nd-body > .nd-panel-strip");
    [...(strip?.querySelectorAll(".nd-strip-btn") ?? [])].find((b)=>b.dataset.tip==="隐藏活动栏")?.click();
    return true;
  })()`);
  await wait(700);
  out.push("after ✕: " + JSON.stringify(await win.webContents.executeJavaScript(snap)));
  const clicked = await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll(".nd-pane-toggle")].find(
      (b) => b.getAttribute("aria-label") === "面板");
    if (!btn) return "no-panel-btn:" + [...document.querySelectorAll(".nd-pane-toggle")].map(b=>b.getAttribute("aria-label")).join("|");
    btn.click();
    return "clicked";
  })()`);
  await wait(700);
  out.push(`paneToggle(${clicked}): ` + JSON.stringify(await win.webContents.executeJavaScript(snap)));
  process.stdout.write(out.join("\n") + "\n");
  app.exit(0);
});
