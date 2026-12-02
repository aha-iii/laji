// Scratch: drive the REAL built renderer (stub bridge) into the Git bottom drawer
// state and screenshot it — Ctrl+J opens the panel, then click the "Git" strip button.
// Run: env -u ELECTRON_RUN_AS_NODE ../../node_modules/.bin/electron scripts/ui-capture-drawer.cjs
const { BrowserWindow, app, session } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const out = process.env.NERVE_UI_OUT ?? join(appRoot, "docs/screenshots/capture-drawer.png");
const light = process.env.NERVE_UI_THEME === "light";
const settleMs = Number(process.env.NERVE_UI_SETTLE_MS ?? 2600);

app.commandLine.appendSwitch("force-device-scale-factor", "1");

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

  await win.loadFile(join(appRoot, "dist/renderer/index.html"));
  await new Promise((r) => setTimeout(r, settleMs));

  // Open the right panel, then hit the Git tool-window button (bottom drawer).
  const opened = await win.webContents.executeJavaScript(`(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true }));
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 500));

  const drawer = await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll(".nd-strip-btn")].find(
      (b) => (b.dataset.tip ?? "") === "提交",
    );
    if (!btn) return "no-git-strip-btn";
    btn.click();
    return "clicked";
  })()`);
  await new Promise((r) => setTimeout(r, 900));

  const state = await win.webContents.executeJavaScript(`(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      drawer: rect(document.querySelector(".nd-drawer")),
      head: rect(document.querySelector(".nd-drawer-head")),
      tab: rect(document.querySelector(".nd-drawer-tab")),
      body: rect(document.querySelector(".nd-drawer-body")),
      strip: rect(document.querySelector(".nd-panel-strip")),
      branchChip: rect(document.querySelector(".nd-branch-chip")),
      branchText: document.querySelector(".nd-branch-name")?.textContent ?? null,
      tabs: [...document.querySelectorAll(".nd-drawer-tab")].map((b) => b.textContent.trim()),
      height: document.querySelector(".nd-drawer")?.getBoundingClientRect().height ?? 0,
    };
  })()`);

  // Hidden windows serve stale frames to capturePage — present before shooting.
  win.show();
  await new Promise((r) => setTimeout(r, 700));

  const image = await win.webContents.capturePage();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, image.toPNG());

  // Second shot: scroll the commit list to the bottom (Unversioned Files group).
  const scrollPath = out.replace(/\.png$/, "-scroll.png");
  const scrolled = await win.webContents.executeJavaScript(`(() => {
    const list = document.querySelector(".nd-commit-list");
    if (!list) return "no-list";
    list.scrollTop = list.scrollHeight;
    return list.scrollTop > 0 ? "scrolled" : "nothing-to-scroll";
  })()`);
  await new Promise((r) => setTimeout(r, 400));
  const scrollImage = await win.webContents.capturePage();
  writeFileSync(scrollPath, scrollImage.toPNG());

  // Third shot: open the commit-message history popup (clock button).
  const historyPath = out.replace(/\.png$/, "-history.png");
  const hist = await win.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector(".nd-commit-history-btn");
    if (!btn) return "no-history-btn";
    btn.click();
    return "clicked";
  })()`);
  await new Promise((r) => setTimeout(r, 500));
  const historyImage = await win.webContents.capturePage();
  writeFileSync(historyPath, historyImage.toPNG());

  // Topbar branch widget: open the picker and shoot it too.
  const popPath = process.env.NERVE_UI_OUT_BRANCH ?? out.replace(/\.png$/, "-branch.png");
  const chip = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(".nd-branch-chip");
    if (!el) return "no-branch-chip";
    el.click();
    return "clicked";
  })()`);
  await new Promise((r) => setTimeout(r, 500));

  const pop = await win.webContents.executeJavaScript(`(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      pop: rect(document.querySelector(".nd-branch-pop")),
      newrow: rect(document.querySelector(".nd-branch-newrow")),
      search: rect(document.querySelector(".nd-branch-search")),
      list: rect(document.querySelector(".nd-branch-list")),
      push: rect(document.querySelector(".nd-branch-push")),
      groups: [...document.querySelectorAll(".nd-branch-group")].map((g) => g.textContent.trim()),
      items: [...document.querySelectorAll(".nd-branch-item")].map((i) => i.textContent.trim()),
    };
  })()`);

  const popImage = await win.webContents.capturePage();
  writeFileSync(popPath, popImage.toPNG());

  process.stdout.write(
    `captured ${out} (${image.getSize().width}x${image.getSize().height})\n` +
      `panelOpen=${opened} gitBtn=${drawer} drawer=${JSON.stringify(state)}\n` +
      `captured ${popPath} chip=${chip} pop=${JSON.stringify(pop)}\n` +
      `captured ${scrollPath} scroll=${scrolled}\n` +
      `captured ${historyPath} history=${hist}\n` +
      (light ? "theme=light\n" : "theme=dark\n"),
  );
  for (const p of errors.slice(0, 6)) process.stderr.write(`renderer error: ${p}\n`);
  app.exit(0);
});
