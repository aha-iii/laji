// Verify IDEA's Conflicts dialog -> three-way merge editor on the LIVE dev server
// (light theme, like the user's reference screenshots). The fixture in
// scripts/ui-capture/preload.cjs fakes an unmerged index when NERVE_UI_CONFLICT=1.
//
// Run:
//   NERVE_UI_CONFLICT=1 env -u ELECTRON_RUN_AS_NODE \
//     <laji-dev>/node_modules/electron/dist/electron.exe scripts/ui-capture-conflict-merge.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/merge-verify";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Row-alignment / tint probe: every pane's content height and the y of a marker
 *  line must match, or the panes have drifted out of sync. */
const PROBE = `(() => {
  const panes = [...document.querySelectorAll(".nd-conflict-pane")];
  const ed = (p) => p.querySelector(".nd-conflict-monaco");
  const lines = (p) => [...p.querySelectorAll(".view-line")];
  const yOf = (p, needle) => {
    const hit = lines(p).find((l) => (l.textContent ?? "").includes(needle));
    if (!hit) return null;
    return Math.round(hit.getBoundingClientRect().top - ed(p).getBoundingClientRect().top);
  };
  const count = (p, cls) => p.querySelectorAll("." + cls).length;
  return {
    panes: panes.length,
    labels: panes.map((p) => p.querySelector(".nd-conflict-pane-head")?.textContent?.trim() ?? ""),
    contentHeights: panes.map((p) => Math.round((p.querySelector(".lines-content")?.getBoundingClientRect().height ?? 0))),
    markers: panes.map((p) => yOf(p, "TIMEOUT_SECONDS")),
    submitMarkers: panes.map((p) => yOf(p, "submit")),
    tintOurs: panes.map((p) => count(p, "nd-cmp-tint-ours")),
    tintTheirs: panes.map((p) => count(p, "nd-cmp-tint-theirs")),
    tintBoth: panes.map((p) => count(p, "nd-cmp-tint-both")),
    filler: panes.map((p) => count(p, "nd-cmp-pad")),
    current: panes.map((p) => count(p, "nd-cmp-current")),
    badges: document.querySelectorAll(".nd-cmp-zone-btn").length,
    clusters: [...document.querySelectorAll(".nd-cmp-gcluster")].map((z) => ({
      track: z.parentElement?.classList.contains("nd-cmp-gutter-track") && z.closest(".nd-cmp-gutter")?.previousElementSibling === null ? "L" : "R",
      top: z.style.top,
      resolved: z.classList.contains("resolved"),
    })),
    bands: [...document.querySelectorAll(".nd-cmp-band")].map((b) => ({
      cls: b.className.replace("nd-cmp-band ", ""),
      top: b.style.top,
      h: b.style.height,
    })).slice(0, 8),
    nav: document.querySelector(".nd-diffdlg-count")?.textContent?.trim() ?? null,
    hint: document.querySelector(".nd-conflict-compare-hint")?.textContent?.trim() ?? null,
    diag: (() => {
      const host = document.querySelectorAll(".nd-conflict-pane")[1]?.querySelector(".nd-conflict-monaco");
      const track = document.querySelectorAll(".nd-cmp-gutter-track")[0];
      const cl = track?.querySelector(".nd-cmp-gcluster");
      const top = (el) => (el ? Math.round(el.getBoundingClientRect().top) : null);
      return {
        hostTop: top(host),
        trackTop: top(track),
        clTop: top(cl),
        clStyleTop: cl?.style.top ?? null,
        spacerH: Math.round(document.querySelector(".nd-cmp-gutter-spacer")?.getBoundingClientRect().height ?? -1),
      };
    })(),
  };
})()`;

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
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = "light"; true`);

  const shot = async (name) => {
    const image = await win.webContents.capturePage();
    mkdirSync(outDir, { recursive: true });
    const p = join(outDir, name);
    writeFileSync(p, image.toPNG());
    return p;
  };

  const openDrawer = async () => {
    const present = await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-log"))`);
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
    await wait(1500);
    return "opened";
  };

  await openDrawer();
  for (let i = 0; i < 10; i += 1) {
    if (await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-log-tree"))`)) break;
    await wait(700);
    await openDrawer();
  }

  // Expand the "origin" folder. Clicking and re-rendering are async, so click
  // once per JS round-trip and re-check from the host between clicks.
  let expandRemote = "already-open";
  for (let i = 0; i < 5; i += 1) {
    const state = await win.webContents.executeJavaScript(`(() => {
      const nameOf = (r) => (r.querySelector(".nd-log-branch-name")?.textContent ?? "").trim();
      const rows = [...document.querySelectorAll(".nd-log-branch")];
      const oi = rows.findIndex((r) => nameOf(r) === "origin");
      const hasRemoteMain = oi >= 0 && rows.slice(oi + 1).some((r) => r.querySelector(".nd-log-ic-branch") && nameOf(r) === "main");
      if (hasRemoteMain) return "open";
      const folder = rows.find((r) => r.querySelector(".nd-log-ic-folder") && nameOf(r) === "origin");
      if (folder) folder.click();
      return "clicked";
    })()`);
    if (state === "open") break;
    expandRemote = `click#${i}`;
    await wait(500);
  }
  await wait(600);

  // The remote entries live under the "origin" folder; pick the LAST row named
  // "main" (local ones come first) that is not the checked-out branch.
  const target = await win.webContents.executeJavaScript(`(() => {
    const nameOf = (r) => (r.querySelector(".nd-log-branch-name")?.textContent ?? "").trim();
    const rows = [...document.querySelectorAll(".nd-log-branch")];
    const oi = rows.findIndex((r) => nameOf(r) === "origin");
    const named = rows.slice(oi + 1).filter((r) => r.querySelector(".nd-log-ic-branch") && nameOf(r) === "main");
    const pick = named.filter((r) => !r.classList.contains("current")).pop();
    if (!pick) return { ok: false, seen: named.length };
    const r = pick.getBoundingClientRect();
    pick.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: Math.round(r.left + 60), clientY: Math.round(r.top + 8),
    }));
    return { ok: true, label: pick.textContent.trim(), y: Math.round(r.top) };
  })()`);
  await wait(600);

  const menu = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll(".nd-context-menu-item")];
    return items.map((b) => ({ label: b.textContent.trim(), disabled: Boolean(b.disabled) }));
  })()`);
  const clicked = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll(".nd-context-menu-item")];
    const co = items.find((b) => (b.textContent ?? "").trim() === "检出");
    if (!co) return "no-checkout-item";
    if (co.disabled) return "checkout-disabled";
    co.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    return "clicked";
  })()`);
  await wait(900);
  // Hidden windows can serve stale frames to capturePage — show before shooting.
  win.show();
  await wait(300);

  const conflicts = await win.webContents.executeJavaScript(`(() => {
    const dlg = document.querySelector(".nd-conflict-list");
    if (!dlg) return { open: false };
    return {
      open: true,
      rows: [...dlg.querySelectorAll(".nd-conflict-item")].map((r) => r.textContent.trim()),
      selected: dlg.querySelector(".nd-conflict-item.selected")?.textContent?.trim() ?? null,
      previewLines: document.querySelectorAll(".nd-conflict-line").length,
      rect: (() => {
        const r = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return [Math.round(b.top), Math.round(b.bottom)];
        };
        const dlg = document.querySelector(".nd-conflict-dialog");
        const cs = dlg ? getComputedStyle(dlg) : null;
        return {
          dialog: r(".nd-conflict-dialog"),
          overlay: (() => {
            const o = document.querySelector(".nd-conflict-overlay");
            return o ? getComputedStyle(o).zIndex : "no-class";
          })(),
          size: cs ? { w: cs.width, h: cs.height, maxH: cs.maxHeight, inner: innerWidth + "x" + innerHeight } : null,
          body: r(".nd-conflict-body"),
          diff: r(".nd-conflict-diff"),
          footer: r(".nd-git-prompt-actions"),
        };
      })(),
      note: document.querySelector(".nd-git-prompt-note")?.textContent?.trim() ?? null,
    };
  })()`);
  const pConf = await shot("conflicts-dialog-light.png");

  // Double-click the first conflicted file -> the three-way merge editor.
  await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector(".nd-conflict-item");
    row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(1800);
  const probe1 = await win.webContents.executeJavaScript(PROBE);
  win.show();
  await wait(400);
  const pMerge = await shot("merge-editor-light.png");

  // Take THEIR side for conflict 2 via the « button in the RIGHT gutter, then
  // walk the conflicts with Page Down (IDEA's keybinding).
  const afterAccept = await win.webContents.executeJavaScript(`(() => {
    const tracks = [...document.querySelectorAll(".nd-cmp-gutter-track")];
    const right = tracks[1];
    if (!right) return "no-gutter";
    const clusters = [...right.children].filter((el) => el.classList.contains("nd-cmp-gcluster"));
    const cl = clusters[1];
    const btn = cl?.querySelector(".nd-cmp-zone-btn");
    if (!btn) return "no-buttons";
    btn.click();
    return "accepted-theirs";
  })()`);
  await wait(700);
  const probe2 = await win.webContents.executeJavaScript(PROBE);

  await win.webContents.executeJavaScript(`(() => {
    const ta = document.querySelectorAll(".nd-conflict-pane")[1]?.querySelector("textarea");
    ta?.focus();
    return Boolean(ta);
  })()`);
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "PageDown" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "PageDown" });
  await wait(600);
  const afterPageDown = await win.webContents.executeJavaScript(
    `({ nav: document.querySelector(".nd-diffdlg-count")?.textContent?.trim() ?? null,
        current: document.querySelectorAll(".nd-cmp-current").length })`,
  );

  // Undo the accepted conflict: the resolved cluster is a single ↩ button;
  // clicking it must restore the ✕»/«✕ pair and the conflict tint.
  const undone = await win.webContents.executeJavaScript(`(() => {
    const cl = [...document.querySelectorAll(".nd-cmp-gcluster.resolved")];
    if (cl.length === 0) return "no-resolved-cluster";
    const btn = cl[0].querySelector(".nd-cmp-zone-btn");
    if (!btn || !btn.querySelector("svg")) return "no-undo-btn";
    btn.click();
    return "clicked-undo";
  })()`);
  await wait(700);
  await wait(700);
  const afterUndo = await win.webContents.executeJavaScript(`(() => {
    return {
      resolved: document.querySelectorAll(".nd-cmp-gcluster.resolved").length,
      acceptBtns: [...document.querySelectorAll(".nd-cmp-gcluster:not(.resolved) .nd-cmp-zone-btn")].length,
      tintBoth: document.querySelectorAll(".nd-cmp-tint-both").length,
    };
  })()`);
  const pAccepted = await shot("merge-editor-accepted-light.png");

  process.stdout.write(
    [
      `expandRemote=${expandRemote} target=${JSON.stringify(target)}`,
      `menu=${JSON.stringify(menu)}`,
      `checkout=${clicked} conflicts=${JSON.stringify(conflicts, null, 1)}`,
      `probe1=${JSON.stringify(probe1, null, 1)}`,
      `afterAccept=${afterAccept}`,
      `probe2=${JSON.stringify(probe2, null, 1)}`,
      `afterPageDown=${JSON.stringify(afterPageDown)}`,
      `undone=${undone} afterUndo=${JSON.stringify(afterUndo)}`,
      `shots=${[pConf, pMerge, pAccepted].join(",")}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 8), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
