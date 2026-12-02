// Verify the LIVE dev instance: loads the running Vite dev server (127.0.0.1:5174)
// with the stub-bridge preload, drives the Git bottom drawer, and screenshots
// (1) commit panel (2) scrolled list (3) message-history popup (4) file row context menu.
// Run: env -u ELECTRON_RUN_AS_NODE ../../node_modules/.bin/electron scripts/ui-capture-commit-live.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir =
  process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";
const light = process.env.NERVE_UI_THEME === "light";
const settleMs = Number(process.env.NERVE_UI_SETTLE_MS ?? 4000);

app.commandLine.appendSwitch("force-device-scale-factor", "1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

  // Open right panel, then click the "提交" tool-window button (bottom drawer).
  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
  );
  await wait(600);

  const drawer = await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll(".nd-strip-btn")].find(
      (b) => (b.dataset.tip ?? "") === "提交",
    );
    if (!btn) return "no-commit-strip-btn:" + [...document.querySelectorAll(".nd-strip-btn")].map(b=>b.dataset.tip).join("|");
    btn.click();
    return "clicked";
  })()`);
  await wait(1200);

  const list = await win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll(".nd-commit-file")].map((el) => ({
      name: el.querySelector(".nd-commit-name")?.textContent ?? null,
      dir: el.querySelector(".nd-commit-dir")?.textContent ?? null,
      cls: el.querySelector(".nd-commit-name")?.className ?? null,
      ticked: Boolean(el.querySelector('input[type="checkbox"]')?.checked),
    }));
    return {
      count: rows.length,
      rows: rows.slice(0, 14),
      groups: [...document.querySelectorAll(".nd-commit-group-head")].map((g) => g.textContent.trim()),
      amend: Boolean(document.querySelector(".nd-commit-amend")),
      historyBtn: Boolean(document.querySelector(".nd-commit-history-btn")),
    };
  })()`);

  win.show();
  await wait(800);
  const p1 = await shot("commit-panel.png");

  // Scrolled to the bottom (Unversioned Files group with per-file rows).
  const scrolled = await win.webContents.executeJavaScript(`(() => {
    const l = document.querySelector(".nd-commit-list");
    if (!l) return "no-list";
    l.scrollTop = l.scrollHeight;
    return "top=" + l.scrollTop;
  })()`);
  await wait(500);
  const p2 = await shot("commit-panel-scroll.png");

  // Re-open the drawer if a previous Escape closed it (the drawer itself is Esc-dismissable).
  const ensureDrawer = async () => {
    const present = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector(".nd-commit-list"))`,
    );
    if (present) return "already";
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll(".nd-strip-btn")].find((b) => (b.dataset.tip ?? "") === "提交");
      if (btn) btn.click();
      return true;
    })()`);
    await wait(900);
    await win.webContents.executeJavaScript(`(() => {
      const l = document.querySelector(".nd-commit-list");
      if (l) l.scrollTop = l.scrollHeight;
      return true;
    })()`);
    await wait(300);
    return "reopened";
  };

  // Right-click a TRACKED (modified) row.
  const ctx = await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector(".nd-commit-file");
    if (!row) return "no-file-row";
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
      clientX: Math.round(r.left + 80), clientY: Math.round(r.top + 12),
    }));
    return "dispatched";
  })()`);
  await wait(700);

  const menuInfo = await win.webContents.executeJavaScript(`(() => {
    const menu = document.querySelector(".nd-context-menu");
    if (!menu) return { open: false };
    return {
      open: true,
      items: [...menu.querySelectorAll(".nd-context-menu-item")].map((b) => ({
        label: b.querySelector(".nd-context-menu-item-label")?.textContent ?? b.textContent.trim(),
        disabled: Boolean(b.disabled),
        danger: b.className.includes("danger"),
      })),
      rect: (() => { const r = menu.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
    };
  })()`);
  const p3 = await shot("commit-context-menu.png");

  // Right-click an UNTRACKED row ("加入版本控制" only appears for status "??").
  await win.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`,
  );
  await wait(400);
  const drawerAfterTracked = await ensureDrawer();
  const ctxUntracked = await win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll(".nd-commit-file")];
    const row = rows.find((el) => (el.querySelector(".nd-commit-name")?.className ?? "").includes("--u")) ?? rows[rows.length - 1];
    if (!row) return "no-row";
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
      clientX: Math.round(r.left + 80), clientY: Math.round(r.top + 12),
    }));
    return "dispatched";
  })()`);
  await wait(700);
  const menuUntracked = await win.webContents.executeJavaScript(`(() => {
    const menu = document.querySelector(".nd-context-menu");
    if (!menu) return { open: false };
    return {
      open: true,
      items: [...menu.querySelectorAll(".nd-context-menu-item")].map((b) => ({
        label: b.querySelector(".nd-context-menu-item-label")?.textContent ?? b.textContent.trim(),
        disabled: Boolean(b.disabled),
      })),
    };
  })()`);
  const p4 = await shot("commit-context-menu-untracked.png");

  // Message-history popup (last: opening it is what the Esc above would dismiss).
  await win.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`,
  );
  await wait(400);
  const drawerAfterUntracked = await ensureDrawer();
  const hist = await win.webContents.executeJavaScript(`(() => {
    const b = document.querySelector(".nd-commit-history-btn");
    if (!b) return "no-history-btn";
    b.click();
    return "clicked";
  })()`);
  await wait(700);
  const historyInfo = await win.webContents.executeJavaScript(`(() => {
    const pop = document.querySelector(".nd-commit-history");
    if (!pop) return { open: false };
    return {
      open: true,
      items: [...pop.querySelectorAll(".nd-commit-history-item")].map((i) => i.textContent.trim()).slice(0, 8),
      rect: (() => { const r = pop.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
      overflow: pop.scrollHeight > pop.clientHeight,
    };
  })()`);
  const p5 = await shot("commit-history.png");

  process.stdout.write(
    [
      `devUrl=${devUrl}`,
      `drawer=${drawer}`,
      `list=${JSON.stringify(list, null, 1)}`,
      `scrolled=${scrolled}`,
      `ctx=${ctx} drawerAfterTracked=${drawerAfterTracked} ${JSON.stringify(menuInfo, null, 1)}`,
      `ctxUntracked=${ctxUntracked} drawerAfterUntracked=${drawerAfterUntracked} ${JSON.stringify(menuUntracked, null, 1)}`,
      `history=${hist} ${JSON.stringify(historyInfo)}`,
      `shots=${[p1, p2, p3, p4, p5].join(",")}`,
      `theme=${light ? "light" : "dark"}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 8), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
