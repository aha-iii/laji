// 「四类待办全在场」场景的量测脚本。
// 数据来源完全是 harness 的 fixture（./preload.cjs 的 `attention` 场景）：两个 run、
// 5 张待办（审批 ×2 / 提问 / 计划 / 模式切换），通过 stub bridge 的 onSessionEvent
// 一次性推进通道 —— 不连 daemon、不碰模型、不需要真审批。
//
// 用法（先确保 renderer dev server 在跑，默认 127.0.0.1:5174）：
//   npx electron apps/laji-agent/scripts/ui-capture/attention-scenario.cjs
// 想在屏幕上看到这个场景（而不是只看 PNG）：
//   $env:NERVE_UI_SHOW="1"; npx electron apps/laji-agent/scripts/ui-capture/attention-scenario.cjs
//   窗口会停着不关，自己看完关掉即可；加 NERVE_UI_HOLD_MS=8000 可以到时自动关。
// 输出：.laji/scratch/attention-scenario/{02-measured.png,measure.json}，
// 全绿 exit 0，任何一条断言失败 exit 1。
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "../..");
const repoRoot = resolve(__dirname, "../../../..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = join(repoRoot, ".laji/scratch/attention-scenario");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

process.env.NERVE_UI_SCENARIO = "attention";
// 默认离屏：只出 PNG，不抢焦点。设 NERVE_UI_SHOW=1 才真的把窗口显示出来。
const show = process.env.NERVE_UI_SHOW === "1";
const holdMs = Number(process.env.NERVE_UI_HOLD_MS ?? 0);
app.commandLine.appendSwitch("force-device-scale-factor", "1");

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show,
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  try {
    await win.loadURL(devUrl);
  } catch {
    console.error(`打不开 ${devUrl}：先起 renderer dev server（或设 NERVE_UI_URL）；本脚本靠注入 DOM 量几何，不能用 dist + 严格 CSP 的窗口。`);
    app.exit(2);
    return;
  }
  await wait(6000);
  if (show) win.showInactive();

  const result = await win.webContents.executeJavaScript(`(() => {
    const R = (el) => { const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height),
        left: Math.round(r.left), w: Math.round(r.width) }; };
    const card = document.querySelector(".approval-dock-card");
    const dock = document.querySelector(".approval-dock");
    if (!card || !dock) return { ok: false, reason: "dock 没出现", dock: !!dock, card: !!card };

    const rows = [...document.querySelectorAll(".approval-dock-row")];
    const chip = (root, sel) => {
      const el = root.querySelector(sel);
      return el ? el.textContent.trim() : null;
    };
    // 每行的可见性用命中测试判定：行中心点命中的元素必须落在这一行内部，
    // 命中主卡就说明行被盖住了（之前 d 卡叠 d 卡时就是这样）。
    const rowInfo = rows.map((row) => {
      const r = row.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
      return {
        chip: chip(row, ".approval-dock-chip"),
        name: chip(row, ".approval-dock-row-name"),
        box: R(row),
        visible: !!hit && (hit === row || row.contains(hit)),
        hitInsideCard: !!hit && card.contains(hit),
      };
    });

    const badge = document.querySelector(".nd-chrome-attention-badge");
    const dockBox = R(dock);
    const cardBox = R(card);
    const rest = document.querySelector(".approval-dock-rest");

    return {
      ok: true,
      winH: window.innerHeight,
      badge: badge ? badge.textContent.trim() : null,
      mainCard: { title: chip(card, ".approval-dock-title"), chip: chip(card, ".approval-dock-chip"), box: cardBox },
      dockBox,
      restBox: rest ? R(rest) : null,
      rowCount: rows.length,
      rows: rowInfo,
      cardInsideViewport: cardBox.top >= 0 && cardBox.bottom <= window.innerHeight,
      dockInsideViewport: dockBox.top >= 0 && dockBox.bottom <= window.innerHeight,
    };
  })()`);

  const img = await win.webContents.capturePage();
  writeFileSync(join(outDir, "02-measured.png"), img.toPNG());
  writeFileSync(join(outDir, "measure.json"), JSON.stringify(result, null, 2));

  const checks = [];
  const expect = (name, pass, detail) => checks.push({ name, pass, detail });
  if (!result.ok) {
    expect("坞出现", false, result.reason);
  } else {
    expect("顶栏注意入口已移除", result.badge === null, `实际 ${result.badge}`);
    expect("排队行 = 4", result.rowCount === 4, `实际 ${result.rowCount}`);
    expect(
      "每行都完整可见（未被主卡盖住）",
      result.rows.every((r) => r.visible && !r.hitInsideCard),
      result.rows.map((r) => `${r.chip}:${r.visible ? "ok" : "covered"}`).join(" "),
    );
    expect("坞不出视口", result.dockInsideViewport, JSON.stringify(result.dockBox));
    const kinds = new Set([result.mainCard.chip, ...result.rows.map((r) => r.chip)]);
    for (const want of ["Write", "Shell", "Plan", "Ask", "Mode"]) {
      expect(`四类都在场（含 ${want}）`, kinds.has(want), [...kinds].join(","));
    }
  }

  console.log(JSON.stringify({ result, checks }, null, 2));
  const failed = checks.filter((c) => !c.pass);
  console.log(failed.length === 0 ? "\nALL PASS" : `\nFAILED: ${failed.map((f) => f.name).join("; ")}`);

  if (show) {
    // 窗口留着给人看：不主动退，等关窗（或 HOLD_MS 到点）。
    win.on("closed", () => app.exit(failed.length === 0 ? 0 : 1));
    if (holdMs > 0) setTimeout(() => app.exit(failed.length === 0 ? 0 : 1), holdMs);
    return;
  }
  app.exit(failed.length === 0 ? 0 : 1);
});
