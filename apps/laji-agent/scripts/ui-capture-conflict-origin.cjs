// Verify the conflict dialogs NAME both sides of a stash pop conflict (IDEA parity):
// the pane/column headers must say "我方（<branch>）" / "暂存的本地改动（来自 <branch>）"
// and the dialogs must carry the operation banner — instead of a bare "对方" that reads
// as "the other branch".
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-conflict-origin.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir =
  process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/conflict-origin-verify";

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
  await wait(4500);

  const js = (label, code) =>
    win.webContents
      .executeJavaScript(code)
      .catch((e) => ({ execErr: `${label}: ${String(e)}` }));

  // 1) Open the branch chip popup and check out another branch. The fixture's
  //    `git:checkout` answers with git's "resolve your current index first", which is
  //    what routes into IDEA's Conflicts dialog.
  const opened = await js(
    "openPopup",
    `(() => {
      const chip = document.querySelector(".nd-branch-chip");
      if (!chip) return "no-chip";
      chip.click();
      return "clicked";
    })()`,
  );
  await wait(700);
  const pick = await js(
    "pickBranch",
    `(() => {
      const rows = [...document.querySelectorAll(".nd-branch-item:not(.current):not(.remote)")];
      const row = rows.find((r) => (r.textContent ?? "").includes("develop")) ?? rows[0];
      if (!row) return { rows: 0 };
      const label = row.textContent.trim();
      row.click();
      return { picked: label, rows: rows.length };
    })()`,
  );
  await wait(1200);

  const conflictsDialog = await js(
    "conflictsDialog",
    `(() => {
      const note = document.querySelector(".nd-conflict-source");
      const heads = [...document.querySelectorAll(".nd-conflict-head > span")].map((s) => s.textContent.trim());
      const firstSides = [...document.querySelectorAll(".nd-conflict-row:not(.nd-conflict-head)")]
        .slice(0, 1)
        .map((r) => [...r.querySelectorAll(":scope > span")].map((s) => s.textContent.trim()));
      return {
        present: Boolean(document.querySelector(".nd-conflict-table")),
        sourceNote: note ? note.textContent.trim() : null,
        heads,
        firstRowSides: firstSides[0] ?? null,
      };
    })()`,
  );

  const shot = async (name) => {
    win.show();
    await wait(500);
    const img = await win.webContents.capturePage();
    mkdirSync(outDir, { recursive: true });
    const p = join(outDir, name);
    writeFileSync(p, img.toPNG());
    return p;
  };
  const shotConflicts = await shot("conflicts-list.png");

  // 2) Double-click a conflicted file → the three-way merge view.
  await js(
    "openCompare",
    `(() => {
      const row = document.querySelector(".nd-conflict-row:not(.nd-conflict-head)");
      if (!row) return "no-row";
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return "dblclicked";
    })()`,
  );
  await wait(2500);

  const compareDialog = await js(
    "compareDialog",
    `(() => {
      const dlg = document.querySelector(".nd-conflict-compare");
      if (!dlg) return { present: false };
      const note = dlg.querySelector(".nd-cmp-srcnote");
      const heads = [...dlg.querySelectorAll(".nd-conflict-pane-head")].map((h) => h.textContent.trim());
      return {
        present: true,
        sourceNote: note ? note.textContent.trim() : null,
        paneHeads: heads,
        panes: dlg.querySelectorAll(".nd-conflict-monaco").length,
      };
    })()`,
  );
  const shotCompare = await shot("conflict-compare.png");

  process.stdout.write(
    [
      `popup=${JSON.stringify(opened)} pick=${JSON.stringify(pick)}`,
      `conflictsDialog=${JSON.stringify(conflictsDialog, null, 1)}`,
      `compareDialog=${JSON.stringify(compareDialog, null, 1)}`,
      `shots=${shotConflicts} | ${shotCompare}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 6), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
