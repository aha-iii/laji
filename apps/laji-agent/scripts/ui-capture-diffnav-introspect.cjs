// Click the nav buttons and read the REAL sub-editors (original+modified) via
// monaco.editor.getEditors() to see whether jumpDiff's reveal+setPosition ran.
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

  const editorInfo = () =>
    win.webContents.executeJavaScript(
      `(async () => {
        const setup = await import("/monaco/setup.ts");
        const eds = setup.monaco.editor.getEditors();
        return eds.map((ed) => ({
          id: ed.getId(),
          pos: ed.getPosition(),
          scrollTop: ed.getScrollTop(),
          model: ed.getModel()?.uri?.toString()?.split("/").pop() ?? null,
          lineCount: ed.getModel()?.getLineCount?.() ?? null,
        }));
      })()`,
    );

  const before = await editorInfo();

  const clickNav = async (title) =>
    win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll(".nd-diffdlg-navbtn")].find((b) => b.title === ${JSON.stringify(title)});
      if (!btn) return { found: false };
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return { found: true, disabled: btn.disabled };
    })()`);

  const click1 = await clickNav("F7");
  await wait(800);
  const afterNext = await editorInfo();

  const click2 = await clickNav("Shift+F7");
  await wait(800);
  const afterPrev = await editorInfo();

  win.show();
  await wait(300);
  mkdirSync(outDir, { recursive: true });
  const shot = join(outDir, "diffnav-introspect2.png");
  writeFileSync(shot, (await win.webContents.capturePage()).toPNG());

  process.stdout.write(
    JSON.stringify({ before, click1, afterNext, click2, afterPrev, errors: errors.slice(0, 5) }, null, 1) + "\n",
  );
  app.exit(0);
});
