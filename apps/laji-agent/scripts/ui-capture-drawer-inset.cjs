// Verify the drawer insets itself against the permanent right-edge activity strip:
// (1) panel open  → drawer right edge == panel left edge
// (2) panel closed → drawer right edge == strip left edge (the strip is permanent
//     chrome now, so the drawer keeps a 48px inset instead of spanning full width)
// Loads the running Vite dev server with the stub-bridge preload (own window,
// does not touch the user's instance).
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir =
  process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";
const settleMs = Number(process.env.NERVE_UI_SETTLE_MS ?? 4000);

app.commandLine.appendSwitch("force-device-scale-factor", "1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const measure = `(() => {
  const drawer = document.querySelector(".nd-drawer");
  const panel = document.querySelector("main .nd-body > .nd-panel");
  const d = drawer?.getBoundingClientRect();
  const p = panel?.getBoundingClientRect();
  return {
    viewport: window.innerWidth,
    drawer: d ? { left: Math.round(d.left), right: Math.round(d.right), width: Math.round(d.width) } : null,
    panel: p ? { left: Math.round(p.left), right: Math.round(p.right), width: Math.round(p.width) } : null,
    drawerStyleRight: drawer?.style.right ?? null,
  };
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

  // Open the drawer via the "提交" strip button.
  const openDrawer = async () => {
    return win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll(".nd-strip-btn")].find(
        (b) => (b.dataset.tip ?? "") === "提交",
      );
      if (!btn) return "no-commit-strip-btn";
      btn.click();
      return "clicked";
    })()`);
  };

  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
  );
  await wait(600);
  await openDrawer();
  await wait(1200);

  // --- Phase 1: panel OPEN → drawer right edge must stop at the panel's left edge.
  const withPanel = await win.webContents.executeJavaScript(measure);
  win.show();
  await wait(800);
  const p1 = await shot("drawer-inset-panel-open.png");

  // --- Phase 2: close the panel via the strip's close button → drawer spans full width.
  const closed = await win.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector(".nd-strip-btn--close");
    if (!btn) return "no-close-btn";
    btn.click();
    return "clicked";
  })()`);
  await wait(900);
  const withoutPanel = await win.webContents.executeJavaScript(measure);
  const p2 = await shot("drawer-inset-panel-closed.png");

  // --- Phase 3: re-open the panel (Ctrl+J toggles it) → drawer insets again.
  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
  );
  await wait(900);
  const again = await win.webContents.executeJavaScript(measure);
  const p3 = await shot("drawer-inset-panel-reopened.png");

  process.stdout.write(
    [
      `panelOpen: ${JSON.stringify(withPanel)}`,
      `panelClosed(${closed}): ${JSON.stringify(withoutPanel)}`,
      `panelReopened: ${JSON.stringify(again)}`,
      `shots=${[p1, p2, p3].join(",")}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 8), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
