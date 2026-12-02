// Verify with REAL mouse input (sendInputEvent → full Chromium hit testing,
// including -webkit-app-region drag rects) that the diff dialog's nav buttons
// are swallowed by the topbar drag region, unlike synthetic .click().
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/diffnav-verify";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const original = Array.from({ length: 200 }, (_, i) => `// line ${i + 1} padding`).join("\n");
const mLines = Array.from({ length: 200 }, (_, i) => `// line ${i + 1} padding`);
mLines[149] = "// line 150 CHANGED_MARKER_XYZ";
const modified = mLines.join("\n");

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1560,
    height: 940,
    show: false,
    // Mirror src/main/window.ts frameOptions("win32") — app-region drag rects
    // are ONLY active in frameless windows, a framed test window can't repro.
    titleBarStyle: "hidden",
    titleBarOverlay: { height: 40 },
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

  await win.webContents.executeJavaScript(
    `(async () => {
      const bus = await import("/components/diffDialogBus.ts");
      bus.openGlobalDiff({ path: "src/demo/LongFile.java", original: ${JSON.stringify(original)}, modified: ${JSON.stringify(modified)} });
      return true;
    })()`,
  );
  await wait(2500);

  const btnRects = await win.webContents.executeJavaScript(`(() => {
    const next = [...document.querySelectorAll(".nd-diffdlg-navbtn")].find((b) => b.title === "F7");
    const r = next.getBoundingClientRect();
    const topbar = document.querySelector(".nd-topbar");
    const tr = topbar?.getBoundingClientRect();
    const chrome = document.querySelector(".nd-app-chrome");
    const cr = chrome?.getBoundingClientRect();
    const dlg = document.querySelector(".nd-diffdlg").getBoundingClientRect();
    const overlay = document.querySelector(".nd-diffdlg-overlay");
    const ovs = overlay ? getComputedStyle(overlay).webkitAppRegion : null;
    const dlgRegion = getComputedStyle(document.querySelector(".nd-diffdlg")).webkitAppRegion;
    return {
      btn: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
      // The upper sliver of the button — inside the chrome/topbar drag rect before the fix.
      btnTopEdge: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 4) },
      btnTop: r.top,
      chrome: cr ? { top: cr.top, bottom: cr.bottom, region: getComputedStyle(chrome).webkitAppRegion } : null,
      topbar: tr ? { top: tr.top, bottom: tr.bottom, region: getComputedStyle(topbar).webkitAppRegion } : null,
      dialog: { top: dlg.top, appRegion: dlgRegion },
      overlayAppRegion: ovs,
    };
  })()`);

  const modState = () =>
    win.webContents.executeJavaScript(
      `(async () => {
        const setup = await import("/monaco/setup.ts");
        const eds = setup.monaco.editor.getEditors();
        const mod = eds[eds.length - 1];
        return { pos: mod.getPosition(), scrollTop: mod.getScrollTop() };
      })()`,
    );

  const before = await modState();

  // Optional A/B: strip the no-drag fix at runtime to prove the drag rect eats
  // the same click without it.
  if (process.env.NERVE_UI_NOFIX === "1") {
    await win.webContents.executeJavaScript(
      `document.querySelector(".nd-diffdlg").style.webkitAppRegion = "normal"; true`,
    );
    await wait(200);
  }

  // REAL input: mouseDown + mouseUp at the button TOP EDGE (inside the drag rect
  // before the fix — this is the click a real user's pointer lands when the
  // dialog header overlaps the chrome/topbar drag strips).
  const t = btnRects.btnTopEdge;
  win.webContents.sendInputEvent({ type: "mouseDown", x: t.x, y: t.y, button: "left", clickCount: 1 });
  await wait(120);
  win.webContents.sendInputEvent({ type: "mouseUp", x: t.x, y: t.y, button: "left", clickCount: 1 });
  await wait(900);
  const afterTopEdgeClick = await modState();

  win.show();
  await wait(300);
  mkdirSync(outDir, { recursive: true });
  const shot = join(outDir, "diffnav-realevent.png");
  writeFileSync(shot, (await win.webContents.capturePage()).toPNG());

  process.stdout.write(
    JSON.stringify({ btnRects, before, afterTopEdgeClick, errors: errors.slice(0, 5) }, null, 1) + "\n",
  );
  app.exit(0);
});
