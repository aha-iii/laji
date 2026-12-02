// Verify the undo-squash confirm dialog copy on the LIVE dev server:
// the title carries the branch, the body is one short line.
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-undo-dialog.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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
  await wait(4000);
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = "light"; true`);

  const openDrawer = async () => {
    const present = await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-log"))`);
    if (present) return;
    await win.webContents.executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
    );
    await wait(500);
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll(".nd-strip-btn")].find((b) => (b.dataset.tip ?? "") === "Git");
      if (btn) btn.click();
      return true;
    })()`);
    await wait(1600);
  };

  for (let i = 0; i < 10; i += 1) {
    await openDrawer();
    const ready = await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-log-commit"))`);
    if (ready) break;
    await wait(700);
  }

  // Right-click the squash result row (the one carrying the 压缩 badge).
  const menuItems = await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll(".nd-log-commit")].find((r) => r.querySelector(".nd-log-squash"));
    if (!row) return { ok: false };
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: Math.round(r.left + 200), clientY: Math.round(r.top + 8),
    }));
    return { ok: true };
  })()`);
  await wait(400);
  const clicked = await win.webContents.executeJavaScript(`(() => {
    const item = [...document.querySelectorAll(".nd-context-menu-item")].find((i) =>
      (i.textContent ?? "").includes("撤销压缩"),
    );
    if (!item) return false;
    /* ContextMenu activates on mousedown, not click. */
    item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(600);

  const dialog = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(".nd-git-prompt-dialog");
    if (!el) return null;
    return {
      title: el.querySelector("h2")?.textContent.trim() ?? null,
      body: el.querySelector(".nd-git-prompt-note")?.textContent.trim() ?? null,
      buttons: [...el.querySelectorAll(".nd-commit-submit")].map((b) => b.textContent.trim()),
    };
  })()`);

  win.show();
  await wait(600);
  mkdirSync(outDir, { recursive: true });
  const shot = join(outDir, "undo-squash-dialog.png");
  writeFileSync(shot, (await win.webContents.capturePage()).toPNG());

  process.stdout.write(
    [
      `menu=${JSON.stringify(menuItems)} clicked=${clicked}`,
      `dialog=${JSON.stringify(dialog, null, 1)}`,
      `shot=${shot}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 5), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
