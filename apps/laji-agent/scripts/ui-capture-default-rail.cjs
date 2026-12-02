// 默认皮肤「可撕离活动栏」交互探针：整条链路照着终端工具栏的手感走一遍 ——
//   ① docked（grip 在顶）  ② 真拖 grip 撕离 → float + 磁吸  ③ 点 ✕ → 右下角胶囊
//   ④ 点胶囊 → 在胶囊这一侧原地展开  ⑤ 双击 grip → 吸回右缘
//   ⑥ 视图菜单关掉 → 只留胶囊  ⑦ 点胶囊 → 解隐藏并原地展开
//
//   env -u ELECTRON_RUN_AS_NODE npx electron scripts/ui-capture-default-rail.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/rail-verify";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面里用的指针事件小工具（React 的 pointerdown + window 上的 pointermove/up）。 */
const HELPERS = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mk = (type, x, y) => new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, buttons: type === "pointerup" ? 0 : 1,
    clientX: x, clientY: y, pointerId: 1, isPrimary: true, pointerType: "mouse",
  });
  const down = (el, x, y) => el.dispatchEvent(mk("pointerdown", x, y));
  const move = (x, y) => window.dispatchEvent(mk("pointermove", x, y));
  const up = (x, y) => window.dispatchEvent(mk("pointerup", x, y));
`;

async function shot(win, name) {
  await wait(400);
  const img = await win.webContents.capturePage();
  writeFileSync(join(outDir, name), img.toPNG());
}

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      // 离屏窗口默认不重绘 → capturePage 拿到上一帧；这一项保证隐藏时也出帧
      paintWhenInitiallyHidden: true,
    },
  });

  const errors = [];
  win.webContents.on("console-message", (e) => {
    const level = typeof e === "object" && e !== null && "level" in e ? e.level : "";
    const text = String((typeof e === "object" && e !== null && "message" in e ? e.message : e) ?? "");
    if (level === "error" || level === 3) errors.push(text);
  });

  await win.loadURL(devUrl);
  win.showInactive();
  await wait(5000);

  const report = {};
  const run = (code) => win.webContents.executeJavaScript(`(async () => { ${HELPERS}\n${code} })()`);

  report.skin = await win.webContents.executeJavaScript(`document.documentElement.dataset.workbenchSkin ?? "(unset)"`);
  // 允许用 NERVE_UI_SKIN 指定要探的皮肤（preload stub 支持 default / whale-pond / …），
  // 不指定时默认探 default 皮肤；跑别的皮肤探针只会全 false —— 直接退出免得误判。
  const expectedSkin = process.env.NERVE_UI_SKIN ?? "default";
  if (report.skin !== expectedSkin) {
    // 终端皮肤用 .tty-float-rail* 一套类名，跑这份探针只会全 false —— 直接退出免得误判
    writeFileSync(join(outDir, "report.json"), JSON.stringify({ skin: report.skin, skipped: "default-skin probe" }, null, 2));
    app.exit(0);
  }
  report.docked = await run(`
    const rail = document.querySelector(".nd-float-rail.is-docked");
    const grip = document.querySelector(".nd-float-rail__grip");
    const strip = document.querySelector(".nd-float-rail > .nd-panel-strip");
    if (!rail) return { present: false };
    const r = rail.getBoundingClientRect();
    const g = grip && grip.getBoundingClientRect();
    const s = strip && strip.getBoundingClientRect();
    return {
      present: true,
      rail: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      grip: g ? { x: Math.round(g.x), y: Math.round(g.y), w: Math.round(g.width), h: Math.round(g.height) } : null,
      strip: s ? { x: Math.round(s.x), y: Math.round(s.y), h: Math.round(s.height) } : null,
    };
  `);
  await shot(win, "01-docked.png");

  // ② 真拖 grip（不是改 store）：拖到窗口中间偏右
  report.dragOut = await run(`
    const grip = document.querySelector(".nd-float-rail__grip");
    if (!grip) return { ok: false };
    const g = grip.getBoundingClientRect();
    const sx = Math.round(g.left + g.width / 2);
    const sy = Math.round(g.top + g.height / 2);
    down(grip, sx, sy);
    await sleep(120);
    move(sx - 120, sy + 90); await sleep(60);
    move(sx - 300, sy + 320); await sleep(80);
    up(sx - 300, sy + 320);
    await sleep(350);
    const el = document.querySelector(".nd-float-rail.is-float");
    if (!el) return { ok: false, why: "no float rail" };
    const r = el.getBoundingClientRect();
    const m = await import("/components/rail-store.ts");
    return {
      ok: true,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      store: m.ndRailStore.get(),
    };
  `);
  await shot(win, "02-float.png");

  // ③ 点 ✕ → 右下角胶囊（不再是「整条隐藏」）
  report.collapseX = await run(`
    const close = document.querySelector(".nd-float-rail__col");
    if (!close) return { ok: false, why: "no close btn" };
    const r = close.getBoundingClientRect();
    down(close, Math.round(r.left + 2), Math.round(r.top + 2));
    await sleep(250);
    const pill = document.querySelector(".nd-float-rail-pill");
    const pr = pill && pill.getBoundingClientRect();
    const m = await import("/components/rail-store.ts");
    return {
      ok: Boolean(pill),
      railGone: !document.querySelector(".nd-float-rail"),
      pill: pr ? { x: Math.round(pr.x), y: Math.round(pr.y), w: Math.round(pr.width), h: Math.round(pr.height), text: pill.textContent } : null,
      store: m.ndRailStore.get(),
    };
  `);
  await shot(win, "03-pill.png");

  // ④ 点胶囊 → 在胶囊这一侧原地展开（不是吸回右缘）
  report.expandFromPill = await run(`
    const pill = document.querySelector(".nd-float-rail-pill");
    if (!pill) return { ok: false, why: "no pill" };
    const r = pill.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    down(pill, x, y);
    await sleep(60);
    up(x, y);
    await sleep(350);
    const float = document.querySelector(".nd-float-rail.is-float");
    const fr = float && float.getBoundingClientRect();
    return {
      ok: Boolean(float) && !document.querySelector(".nd-float-rail.is-docked"),
      pillGone: !document.querySelector(".nd-float-rail-pill"),
      rect: fr ? { x: Math.round(fr.x), y: Math.round(fr.y), w: Math.round(fr.width), h: Math.round(fr.height) } : null,
      atRightEdge: fr ? Math.round(window.innerWidth - fr.right) <= 4 : false,
    };
  `);
  await shot(win, "04-expanded.png");

  // ⑤ 双击 grip → 吸回右缘
  report.dockBack = await run(`
    const grip = document.querySelector(".nd-float-rail__grip");
    if (!grip) return { ok: false, why: "no grip" };
    grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await sleep(350);
    const docked = document.querySelector(".nd-float-rail.is-docked");
    return { ok: Boolean(docked), floatGone: !document.querySelector(".nd-float-rail.is-float") };
  `);
  await shot(win, "05-docked-again.png");

  // ⑥ 视图 → 工具活动栏 关掉：只留胶囊
  report.hideViaMenu = await run(`
    const trigger = [...document.querySelectorAll(".nd-menu-trigger")].find((el) => el.textContent.includes("视图"));
    if (!trigger) return { ok: false, why: "no view trigger" };
    trigger.click();
    await sleep(120);
    const item = [...document.querySelectorAll(".nd-menu-item")].find((el) => el.textContent.includes("工具活动栏"));
    if (!item) return { ok: false, why: "no item" };
    item.click();
    await sleep(250);
    const pill = document.querySelector(".nd-float-rail-pill");
    const r = pill && pill.getBoundingClientRect();
    return {
      ok: Boolean(pill),
      railGone: !document.querySelector(".nd-float-rail"),
      pill: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), text: pill.textContent } : null,
    };
  `);
  await shot(win, "06-hidden-pill.png");

  // ⑦ 点胶囊 → 解隐藏 + 原地展开
  report.restoreFromHidden = await run(`
    const pill = document.querySelector(".nd-float-rail-pill");
    if (!pill) return { ok: false, why: "no pill" };
    const r = pill.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    down(pill, x, y);
    await sleep(60);
    up(x, y);
    await sleep(400);
    const float = document.querySelector(".nd-float-rail.is-float");
    return { ok: Boolean(float), pillGone: !document.querySelector(".nd-float-rail-pill") };
  `);
  await shot(win, "07-restored-float.png");

  // 收尾：吸回右缘，别把 nd store 留在浮动态
  await run(`
    const m = await import("/components/rail-store.ts");
    m.ndRailStore.set({ ...m.ndRailStore.get(), mode: "docked", collapsed: false, x: 0, y: 0, px: undefined, py: undefined });
    return true;
  `);

  report.errors = errors;
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  app.exit(0);
});
