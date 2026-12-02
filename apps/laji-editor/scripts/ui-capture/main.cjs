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
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  win.webContents.on("console-message", (event) => {
    const level = typeof event === "object" && event !== null && "level" in event ? event.level : "";
    const message = typeof event === "object" && event !== null && "message" in event ? event.message : String(event);
    if (level === "error" || level === 3) problems.push(String(message));
  });
  win.webContents.on("render-process-gone", (_e, details) => problems.push(`renderer gone: ${details.reason}`));

  await win.loadFile(join(appRoot, "dist/renderer/index.html"));
  await new Promise((r) => setTimeout(r, settleMs));

  const mounted = await win.webContents.executeJavaScript("document.querySelector('.nd-root') !== null");
  if (!mounted) problems.push("renderer did not mount (.nd-root missing)");
  const overflow = await win.webContents.executeJavaScript("document.documentElement.scrollWidth - document.documentElement.clientWidth");
  if (overflow > 0) problems.push(`horizontal overflow of ${overflow}px`);

  const image = await win.webContents.capturePage();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, image.toPNG());
  process.stdout.write(`captured ${out} (${image.getSize().width}x${image.getSize().height})\n`);

  for (const p of problems) process.stderr.write(`renderer problem: ${p}\n`);
  app.exit(problems.length === 0 ? 0 : 1);
});
