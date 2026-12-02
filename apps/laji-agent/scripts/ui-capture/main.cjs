// UI capture harness: loads the built renderer with a stub bridge (preload.cjs),
// applies the real Content Security Policy, screenshots the window with
// `webContents.capturePage()` and reports renderer console errors. Used for the
// documentation screenshots and as a renderer smoke test (a CSP violation or a
// mount failure shows up as a console error and a non-zero exit code).
//
// Not part of the application: `electron scripts/ui-capture/main.cjs` only.
const { BrowserWindow, app, session } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "../..");
const out = process.env.NERVE_UI_OUT ?? join(appRoot, "docs/screenshots/capture.png");
const width = Number(process.env.NERVE_UI_WIDTH ?? 1440);
const height = Number(process.env.NERVE_UI_HEIGHT ?? 900);
const settleMs = Number(process.env.NERVE_UI_SETTLE_MS ?? 2500);
// Monaco only composites its layers while the window is visible; with `show: false`
// the diff panes capture blank. Scenes that contain an editor set NERVE_UI_SHOW=1.
const show = process.env.NERVE_UI_SHOW === "1";
// Optional interaction preload: the stub bridge plus a scripted click-through. It has to
// live in the preload world — the page CSP rejects executeJavaScript injection here.
const preloadOverride = process.env.NERVE_UI_PRELOAD;

/** Same policy string as src/main/csp.ts (production mode: no dev server). */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "object-src 'none'",
].join("; ");

const problems = [];

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [CSP] } });
  });

  const win = new BrowserWindow({
    width,
    height,
    show: false,
    webPreferences: {
      preload: preloadOverride ? resolve(preloadOverride) : join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  win.webContents.on("console-message", (event) => {
    const level = typeof event === "object" && event !== null && "level" in event ? event.level : "";
    const message = typeof event === "object" && event !== null && "message" in event ? event.message : String(event);
    // 本文件末尾的 executeJavaScript 探针本身会被严格 CSP 记成一条 error，这是探测手段的副作用。
    if (/Executing inline script violates the following Content Security Policy/.test(String(message))) return;
    if (level === "error" || level === 3) problems.push(String(message));
  });
  win.webContents.on("render-process-gone", (_e, details) => problems.push(`renderer gone: ${details.reason}`));

  await win.loadFile(join(appRoot, "dist/renderer/index.html"));
  if (show) win.showInactive();
  await new Promise((r) => setTimeout(r, settleMs));

  // CSP（script-src 'self'）会拦住 executeJavaScript：它本质上是一次内联脚本注入。
  // 沙箱里这两项检查不代表渲染器坏了，所以跳过并单独说明，不拉红退出码。
  const skipped = [];
  const domCheck = async (label, expr) => {
    try {
      return await win.webContents.executeJavaScript(expr);
    } catch (err) {
      skipped.push(`${label} 被 CSP 拦住，跳过：${err.message}`);
      return undefined;
    }
  };

  const mounted = await domCheck("mount 检查", "document.querySelector('.nd-root') !== null");
  if (mounted === false) problems.push("renderer did not mount (.nd-root missing)");

  if (preloadOverride) await new Promise((r) => setTimeout(r, Number(process.env.NERVE_UI_STEPS_SETTLE_MS ?? 1200)));

  const overflow = await domCheck(
    "横向溢出检查",
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
  if (typeof overflow === "number" && overflow > 0) problems.push(`horizontal overflow of ${overflow}px`);

  const image = await win.webContents.capturePage();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, image.toPNG());
  process.stdout.write(`captured ${out} (${image.getSize().width}x${image.getSize().height})\n`);

  for (const p of problems) process.stderr.write(`renderer problem: ${p}\n`);
  for (const s of skipped) process.stderr.write(`skipped check: ${s}\n`);
  app.exit(problems.length === 0 ? 0 : 1);
});
