// Probe the workspace explorer (files tab, left tree pane) click behavior on the
// LIVE dev server: click a folder row, record every DOM/class mutation frame by
// frame, and assert the expansion actually sticks (no "first click ignored").
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-tree-click.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/tree-click-probe";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** executeJavaScript with logging so a throwing page script names its step. */
async function js(win, label, code) {
  try {
    return await win.webContents.executeJavaScript(code);
  } catch (e) {
    process.stdout.write(`STEP_FAILED ${label}: ${e && e.message ? e.message : String(e)}\n`);
    return null;
  }
}

process.on("unhandledRejection", (e) => {
  process.stdout.write(`UNHANDLED ${e && e.message ? e.message : String(e)}\n`);
  app.exit(1);
});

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
  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    process.stdout.write(`did-fail-load ${code} ${desc} ${url}\n`);
  });
  await win.loadURL(devUrl);
  await wait(4000);

  // Open the right panel (pane toggle), then its Files tab (strip data-tip === "文件").
  const opened = await js(win, "openPanelAndFiles", `(() => {
    const toggle = document.querySelector(".nd-pane-toggle");
    if (toggle) toggle.click();
    return Boolean(toggle);
  })()`);
  process.stdout.write(`panelToggled=${opened}\n`);
  await wait(800);
  const opened2 = await js(win, "openFilesTab", `(() => {
    const btn = [...document.querySelectorAll(".nd-strip-btn")].find((b) => (b.dataset.tip ?? "") === "文件");
    if (btn) btn.click();
    return Boolean(btn);
  })()`);
  process.stdout.write(`openFilesTab=${opened2}\n`);
  await wait(800);

  // Instrument: log every class mutation on tree rows + added/removed nodes under the tree pane.
  const instrumented = await js(win, "instrument", `(() => {
    window.__log = [];
    const pane = document.querySelector(".nd-files-tree-pane");
    if (!pane) return false;
    const mo = new MutationObserver((muts) => {
      const t0 = performance.now();
      for (const m of muts) {
        if (m.type === "attributes") {
          const el = m.target;
          if (el.classList?.contains("nd-tree-row") || el.classList?.contains("chev") || el.classList?.contains("nd-tree-name")) {
            window.__log.push({ t: Math.round(t0), kind: "attr", cls: el.getAttribute("class"), path: el.closest("[data-path]")?.dataset.path ?? null });
          }
        } else if (m.type === "childList") {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1) window.__log.push({ t: Math.round(t0), kind: "add", html: n.outerHTML?.slice(0, 120) });
          }
          for (const n of m.removedNodes) {
            if (n.nodeType === 1) window.__log.push({ t: Math.round(t0), kind: "del", html: n.outerHTML?.slice(0, 120) });
          }
        }
      }
    });
    mo.observe(pane, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
    window.__mo = mo;
    return true;
  })()`);
  process.stdout.write(`instrumented=${instrumented}\n`);

  const rows = await js(win, "rows", `(() => {
    return [...document.querySelectorAll(".nd-files-tree-pane .nd-tree-row")].map((r) => ({
      path: r.dataset.path,
      cls: r.getAttribute("class"),
      chev: r.querySelector(".chev")?.getAttribute("class"),
    }));
  })()`);

  const clickRow = async (path) => {
    return win.webContents.executeJavaScript(`(() => {
      const row = document.querySelector('.nd-files-tree-pane [data-path="${path}"]');
      if (!row) return false;
      row.click();
      return true;
    })()`);
  };
  const snapshot = () =>
    win.webContents.executeJavaScript(`(() => {
      const sel = (p) => document.querySelector('.nd-files-tree-pane [data-path="' + p + '"] .chev')?.getAttribute("class") ?? null;
      const uls = document.querySelectorAll(".nd-files-tree-pane .nd-tree ul ul").length;
      return { cratesChev: sel("crates"), appsChev: sel("apps"), nestedUlCount: uls };
    })()`);

  // --- Test 1: single click on "crates" (dir) ---
  const click1 = await clickRow("crates");
  await wait(300);
  const snap1 = await snapshot();
  await wait(1200);
  const snap1b = await snapshot();

  // --- Test 2: click again (collapse) ---
  await clickRow("crates");
  await wait(300);
  const snap2 = await snapshot();

  // --- Test 3: rapid double click (expand + collapse race) ---
  await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('.nd-files-tree-pane [data-path="crates"]');
    row.click(); row.click();
    return true;
  })()`);
  await wait(400);
  const snap3 = await snapshot();

  const log = await win.webContents.executeJavaScript(`window.__log.splice(0, window.__log.length)`);
  await win.webContents.executeJavaScript(`window.__mo?.disconnect(); true`);

  win.show();
  await wait(400);
  const image = await win.webContents.capturePage();
  mkdirSync(outDir, { recursive: true });
  const p = join(outDir, "tree-click-probe.png");
  writeFileSync(p, image.toPNG());

  process.stdout.write(
    [
      `rows=${JSON.stringify(rows, null, 1)}`,
      `click1=${click1} snapAfter300ms=${JSON.stringify(snap1)} snapAfter1500ms=${JSON.stringify(snap1b)}`,
      `afterSecondClick=${JSON.stringify(snap2)}`,
      `afterRapidDoubleClick=${JSON.stringify(snap3)}`,
      `mutations=${JSON.stringify(log.slice(0, 60), null, 1)}`,
      `shot=${p}`,
    ].join("\n") + "\n",
  );
  app.exit(0);
});
