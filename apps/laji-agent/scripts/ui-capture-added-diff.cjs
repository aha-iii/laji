// Probe the added-file diff pane: does .nd-added-line actually paint?
// Opens the dev renderer in Electron, fires diffDialogBus with an added file
// (original "", modified "123\n"), then reports the decoration DOM + computed
// background and grabs a screenshot.
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/added-diff-verify";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1300,
    height: 820,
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
  await wait(4500);

  const opened = await win.webContents.executeJavaScript(
    `(async () => {
      const bus = await import("/components/diffDialogBus.ts");
      bus.openGlobalDiff({ path: "readme.md", original: "", modified: "123\\n", added: true });
      return true;
    })()`,
  );

  await wait(2500);

  // Did the component effect run at all? lineDecorationsWidth is set to 14 by it.
  const effectProbe = await win.webContents.executeJavaScript(
    `(async () => {
      const setup = await import("/monaco/setup.ts");
      const eds = setup.monaco.editor.getEditors();
      const plain = eds.filter((e) => typeof e.getOriginalEditor !== "function");
      const info = plain.map((e) => ({
        id: e.getId(),
        width: e.getOption(setup.monaco.editor.EditorOption.lineDecorationsWidth),
        model: e.getModel()?.uri?.toString()?.split("/").pop() ?? null,
        lines: e.getModel()?.getLinesContent?.() ?? null,
      }));
      // Report the app's own decorations only — no manual injection.
      const target = plain[plain.length - 1];
      const before = document.querySelectorAll(".nd-added-line").length;
      void target;
      await new Promise((r) => setTimeout(r, 600));
      const after = document.querySelectorAll(".nd-added-line").length;
      const el = document.querySelector(".nd-added-line");
      return { info, before, after, bg: el ? getComputedStyle(el).backgroundColor : null, cls: el?.className ?? null };
    })()`,
  );

  const probe = await win.webContents.executeJavaScript(
    `(() => {
      const dlg = document.querySelector(".nd-diffdlg");
      if (!dlg) return { dialog: false };
      const lines = [...dlg.querySelectorAll(".view-line")];
      const added = [...dlg.querySelectorAll(".nd-added-line")];
      const marks = [...dlg.querySelectorAll(".nd-diff-mark.add")];
      const sample = added[0];
      return {
        dialog: true,
        title: dlg.querySelector(".nd-diffdlg-name")?.textContent ?? null,
        chip: dlg.querySelector(".nd-diffdlg-count")?.textContent ?? null,
        viewLines: lines.length,
        addedLineEls: added.length,
        gutterMarks: marks.length,
        sampleTag: sample?.tagName ?? null,
        sampleClass: sample?.className ?? null,
        sampleBg: sample ? getComputedStyle(sample).backgroundColor : null,
        viewLineBg: lines[0] ? getComputedStyle(lines[0]).backgroundColor : null,
        // Where does the decoration class actually land?
        allAddedAncestors: added.slice(0, 3).map((el) => el.parentElement?.className ?? null),
        cssLoaded: [...document.styleSheets].some((s) => {
          try { return [...s.cssRules].some((r) => r.selectorText === ".nd-added-line"); } catch { return false; }
        }),
      };
    })()`,
  );

  win.webContents.invalidate();
  await wait(450);
  const img = await win.webContents.capturePage();
  const shot = join(outDir, "added-diff.png");
  writeFileSync(shot, img.toPNG());

  writeFileSync(join(outDir, "report.json"), JSON.stringify({ opened, effectProbe, probe, errors, shot }, null, 2));
  console.log(JSON.stringify({ effectProbe, probe, errors, shot }, null, 2));
  app.exit(0);
}).catch((e) => {
  console.error("PROBE FAILED", e);
  app.exit(1);
});
