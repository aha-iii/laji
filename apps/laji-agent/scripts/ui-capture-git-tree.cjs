// Verify the Git log tool window's left tree on the LIVE dev server (light theme):
// folder/branch/tag icons, folder-before-branch ordering, and the separate Tags section
// plus the green "unpushed" commit dot.
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-git-tree.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir =
  process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";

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
  await wait(4000);
  await win.webContents.executeJavaScript(
    `document.documentElement.dataset.theme = "light"; true`,
  );

  const openDrawer = async () => {
    const present = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector(".nd-log"))`,
    );
    if (present) return "already";
    await win.webContents.executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true })); true`,
    );
    await wait(500);
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll(".nd-strip-btn")].find((b) => (b.dataset.tip ?? "") === "Git");
      if (btn) btn.click();
      return true;
    })()`);
    await wait(1600);
    return "opened";
  };

  await openDrawer();
  for (let i = 0; i < 10; i += 1) {
    const ready = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector(".nd-log-tree"))`,
    );
    if (ready) break;
    await wait(700);
    await openDrawer();
  }

  const tree = await win.webContents.executeJavaScript(`(() => {
    const root = document.querySelector(".nd-log-tree");
    if (!root) return { ok: false };
    const heads = [...root.querySelectorAll(".nd-log-tree-head")].map((h) => h.textContent.trim());
    const subHeads = [...root.querySelectorAll(".nd-log-tree-head--sub")].map((h) => h.textContent.trim());
    const rows = [...root.querySelectorAll(".nd-log-branch")].map((r) => ({
      text: r.textContent.trim(),
      icon: r.querySelector("svg")?.getAttribute("data-icon") ?? r.querySelector("svg")?.className?.baseVal ?? null,
    }));
    const svgPaint = (el) => {
      if (!el) return null;
      const st = getComputedStyle(el);
      return { color: st.color, fill: st.fill, cls: el.getAttribute("class") };
    };
    const tagRow = [...root.querySelectorAll(".nd-log-branch")].find((r) =>
      r.querySelector(".nd-log-ic-tag"),
    );
    const folderRow = [...root.querySelectorAll(".nd-log-branch")].find((r) =>
      r.querySelector(".nd-log-ic-folder"),
    );
    const branchRow = [...root.querySelectorAll(".nd-log-branch")].find((r) =>
      r.querySelector(".nd-log-ic-branch"),
    );
    return {
      ok: true,
      heads,
      subHeads,
      rowCount: rows.length,
      rows,
      hasFolderIcon: Boolean(folderRow),
      folderIconPaint: svgPaint(folderRow?.querySelector(".nd-log-ic-folder")),
      hasBranchIcon: Boolean(branchRow),
      branchIconPaint: svgPaint(branchRow?.querySelector(".nd-log-ic-branch")),
      hasTagIcon: Boolean(tagRow),
      tagIconPaint: svgPaint(tagRow?.querySelector(".nd-log-ic-tag")),
      tagRowText: tagRow?.textContent.trim() ?? null,
      // Ordering probe: icon classes seen while walking the tree top-down.
      iconOrder: [...root.querySelectorAll(".nd-log-ic-folder, .nd-log-ic-branch, .nd-log-ic-tag")].map(
        (i) => (i.getAttribute("class") ?? "").replace("icon ", ""),
      ),
    };
  })()`);

  const dots = await win.webContents.executeJavaScript(`(() => {
    const list = [...document.querySelectorAll(".nd-log-dot")];
    return {
      total: list.length,
      unpushed: list.filter((d) => d.classList.contains("unpushed")).length,
      unpushedBg: (() => {
        const d = list.find((x) => x.classList.contains("unpushed"));
        return d ? getComputedStyle(d).backgroundColor : null;
      })(),
      pushedBg: (() => {
        const d = list.find((x) => !x.classList.contains("unpushed"));
        return d ? getComputedStyle(d).backgroundColor : null;
      })(),
    };
  })()`);

  win.show();
  await wait(600);
  const image = await win.webContents.capturePage();
  mkdirSync(outDir, { recursive: true });
  const p = join(outDir, "log-tree-tags-light.png");
  writeFileSync(p, image.toPNG());

  process.stdout.write(
    [
      `tree=${JSON.stringify(tree, null, 1)}`,
      `dots=${JSON.stringify(dots)}`,
      `shot=${p}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 6), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
