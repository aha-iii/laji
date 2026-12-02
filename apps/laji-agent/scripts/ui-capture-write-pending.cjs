// Render the real WriteHarnessBlock with a streaming-arguments line, so the summary row and the
// new pending-paper body are captured together under light + dark tokens.
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const REPO = (process.env.LAJI_REPO_ROOT ?? resolve(appRoot, "../..")).replace(/\\/g, "/");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/write-pending";

app.commandLine.appendSwitch("force-device-scale-factor", "2");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      paintWhenInitiallyHidden: true,
    },
  });
  const errors = [];
  win.webContents.on("console-message", (e) => {
    const level = typeof e === "object" && e !== null && "level" in e ? e.level : "";
    if (level === "error" || level === 3) errors.push(String(e.message ?? e));
  });

  await win.loadURL(devUrl);
  await wait(4500);

  const mounted = await win.webContents.executeJavaScript(`(async () => {
    const ReactMod = await import("/@id/react");
    const React = ReactMod.default ?? ReactMod;
    const rdcMod = await import("/@id/react-dom/client");
    const createRoot = rdcMod.createRoot ?? rdcMod.default?.createRoot;
    const ui = await import("/@fs/${REPO}/packages/laji-ui/src/components/WriteHarnessBlock.tsx");
    const i18n = await import("/@fs/${REPO}/packages/laji-ui/src/i18n/index.ts");

    const stage = document.createElement("div");
    stage.id = "wp-stage";
    stage.style.cssText = "position:fixed;inset:0;z-index:99999;overflow:auto;padding:26px;box-sizing:border-box";
    document.body.appendChild(stage);

    const root = createRoot(stage);
    const el = React.createElement;

    const line = {
      kind: "tool-write",
      id: "l1",
      running: true,
      failed: false,
      path: "",
      detail: "",
      tool: {
        toolName: "builtin:write_file",
        argumentsJson: "",
        callId: "call-1",
        output: "",
        writePreview: "",
        argsStreaming: true,
      },
    };

    window.__render = (mode) => {
      const dark = mode === "dark";
      stage.style.background = dark ? "#1e1e1e" : "#ffffff";
      const vars = dark
        ? { "--laji-foreground": "#e4e6ec", "--laji-editor-background": "#1e1e1e", "--laji-editorWidget-background": "#252526", "--ui-surface": "#252526" }
        : { "--laji-foreground": "#1c1c1c", "--laji-editor-background": "#ffffff", "--laji-editorWidget-background": "#fbfbfb", "--ui-surface": "#fbfbfb" };
      root.render(
        el("div", { style: Object.assign({ width: "560px", padding: "16px 18px", borderRadius: "8px" }, vars) },
          el(i18n.WebviewI18nProvider, { locale: "zh-CN" },
            el("div", { className: "activity-stream" },
              el(ui.WriteHarnessBlock, { line: line, runId: "r1", pendingApproval: false, onOpenFile: function () {} })
            )
          )
        )
      );
    };
    window.__render("dark");
    return "mounted";
  })()`);

  await wait(6500);

  const probe = await win.webContents.executeJavaScript(`(() => {
    const inks = Array.prototype.slice.call(document.querySelectorAll(".write-pending-ink"));
    const pen = document.querySelector(".write-pending-pen");
    const summary = document.querySelector(".write-harness-summary");
    return {
      inkCount: inks.length,
      penStroke: pen ? getComputedStyle(pen).stroke : null,
      inkStroke: inks[0] ? getComputedStyle(inks[0]).stroke : null,
      summaryText: summary ? summary.textContent : null,
      hasPendingText: Boolean(document.querySelector(".write-diff-empty")),
      offsets: inks.map(function (n) { return Number(n.style.strokeDashoffset).toFixed(1); }),
    };
  })()`);

  await wait(1200);
  const offsetsLater = await win.webContents.executeJavaScript(
    `Array.prototype.slice.call(document.querySelectorAll(".write-pending-ink")).map(function (n) { return Number(n.style.strokeDashoffset).toFixed(1); })`,
  );

  const verbProbe = await win.webContents.executeJavaScript(`(async () => {
    const mod = await import("/@fs/${REPO}/packages/laji-ui/src/harness-stream-kind.ts");
    const t = function (k) { return k; };
    const prep = mod.buildHarnessStreamModel({ kind: "tool-write", running: true, path: "", tool: { toolName: "builtin:write_file", argsStreaming: true } }, t);
    const exec = mod.buildHarnessStreamModel({ kind: "tool-write", running: true, path: "/a/b.html", tool: { toolName: "builtin:write_file", argsStreaming: false } }, t);
    return { preparingVerb: prep && prep.verb, preparingName: prep && prep.name, executingVerb: exec && exec.verb, executingName: exec && exec.name };
  })()`);

  const shoot = async (name) => {
    win.webContents.invalidate();
    await wait(400);
    const img = await win.webContents.capturePage();
    const file = join(outDir, name);
    writeFileSync(file, img.toPNG());
    return file;
  };

  const darkShot = await shoot("write-pending-dark.png");
  await win.webContents.executeJavaScript(`window.__render("light")`);
  await wait(4200);
  const lightShot = await shoot("write-pending-light.png");

  const report = {
    mounted,
    probe,
    verbProbe,
    offsetsLater,
    animating: JSON.stringify(probe.offsets) !== JSON.stringify(offsetsLater),
    errors,
    darkShot,
    lightShot,
  };
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  app.exit(0);
}).catch((e) => {
  console.error("PROBE FAILED", e);
  app.exit(1);
});
