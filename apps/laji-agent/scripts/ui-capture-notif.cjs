// Screenshot the persistent bottom-right error notifications (IDEA balloons)
// on the LIVE dev server. Drives the store through the dev-only
// `window.__lajiNotif` handle and asserts stacking, dedupe, expand + dismiss.
// Run: env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe \
//        apps/laji-agent/scripts/ui-capture-notif.cjs
const { BrowserWindow, app } = require("electron");
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/notif";
mkdirSync(outDir, { recursive: true });
const logFile = join(outDir, "run.log");
function log(msg) {
  appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
  console.log(msg);
}

app.commandLine.appendSwitch("force-device-scale-factor", "1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function shoot(win, name) {
  win.webContents.invalidate();
  await wait(450);
  const image = await win.capturePage();
  const file = join(outDir, `${name}.png`);
  writeFileSync(file, image.toPNG());
  log(`[shot] ${file}`);
}

app.whenReady().then(async () => {
  log("[boot] whenReady");
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      backgroundThrottling: false,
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
  await wait(5000);
  log("[boot] page loaded");

  await win.webContents.executeJavaScript(`(() => {
    const style = document.createElement("style");
    style.textContent = ".nd-notif,.nd-notifs{animation:none!important}";
    document.head.appendChild(style);
    return true;
  })()`);

  const hook = await win.webContents.executeJavaScript(`typeof window.__lajiNotif`);
  log("[hook] " + hook);

  const before = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector(".nd-shell") || document.body;
    const r = body.getBoundingClientRect();
    return { top: Math.round(r.top), height: Math.round(r.height) };
  })()`);

  // 01: one error with multi-line git stderr → title + expandable detail +
  // an IDEA-style action link ("Resolve conflicts...").
  await win.webContents.executeJavaScript(`window.__lajiNotif.push("检出 feature/x 失败\\nerror: Your local changes to the following files would be overwritten by checkout:\\n\\tsrc/main/ipc.ts\\nPlease commit your changes or stash them before you switch branches.", { label: "Resolve conflicts...", run: () => {} }); true`);
  await wait(400);
  await shoot(win, "01-single-error");

  // 02: second error + a duplicate → two cards, the repeated one shows ×2.
  await win.webContents.executeJavaScript(`window.__lajiNotif.push("推送 origin/dev 失败\\nfatal: unable to access 'https://git.recloud.com.cn/…': The requested URL returned error: 502"); true`);
  await win.webContents.executeJavaScript(`window.__lajiNotif.push("推送 origin/dev 失败\\nfatal: unable to access 'https://git.recloud.com.cn/…': The requested URL returned error: 502"); true`);
  await wait(400);
  await shoot(win, "02-stack-with-dedupe");
  const stack = await win.webContents.executeJavaScript(`(() => ({
    cards: document.querySelectorAll(".nd-notif").length,
    titles: [...document.querySelectorAll(".nd-notif-title")].map((n) => n.textContent),
    counts: [...document.querySelectorAll(".nd-notif-count")].map((n) => n.textContent),
    actionLink: document.querySelector(".nd-notif-action")?.textContent ?? null,
    detailClamped: [...document.querySelectorAll(".nd-notif-detail")].map((n) => getComputedStyle(n).webkitLineClamp),
  }))()`);
  log("[stack] " + JSON.stringify(stack));

  // 03: expand the first card's detail.
  await win.webContents.executeJavaScript(`document.querySelector(".nd-notif-chev")?.click(); true`);
  await wait(250);
  const expanded = await win.webContents.executeJavaScript(`(() => {
    const d = document.querySelector(".nd-notif-detail");
    return { open: d?.classList.contains("is-open") ?? false, text: (d?.textContent ?? "").slice(0, 60) };
  })()`);
  log("[expand] " + JSON.stringify(expanded));
  await shoot(win, "03-expanded");

  // 04: dismiss the first card via its action link, the other via its ✕.
  await win.webContents.executeJavaScript(`document.querySelector(".nd-notif-action")?.click(); true`);
  await wait(250);
  const afterAction = await win.webContents.executeJavaScript(`document.querySelectorAll(".nd-notif").length`);
  log("[action] remaining=" + afterAction);
  await win.webContents.executeJavaScript(`document.querySelector(".nd-notif-x")?.click(); true`);
  await wait(250);
  const afterDismiss = await win.webContents.executeJavaScript(`document.querySelectorAll(".nd-notif").length`);
  log("[dismiss] remaining=" + afterDismiss);
  await shoot(win, "04-cleared");

  const after = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector(".nd-shell") || document.body;
    const r = body.getBoundingClientRect();
    const s = document.querySelector(".nd-notifs");
    return {
      body: { top: Math.round(r.top), height: Math.round(r.height) },
      position: s ? getComputedStyle(s).position : null,
      right: s ? getComputedStyle(s).right : null,
      bottom: s ? getComputedStyle(s).bottom : null,
      zIndex: s ? getComputedStyle(s).zIndex : null,
    };
  })()`);
  log("[before] " + JSON.stringify(before));
  log("[after ] " + JSON.stringify({ body: after.body, shift: before.top - after.body.top, pos: after.position, right: after.right, bottom: after.bottom, z: after.zIndex }));
  log("[console errors] " + JSON.stringify(errors.slice(0, 5)));

  await wait(300);
  app.quit();
}).catch((err) => {
  log("[fatal] " + (err && err.stack ? err.stack : String(err)));
  app.quit();
});
