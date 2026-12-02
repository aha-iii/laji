// Verify the Git log dialogs on the LIVE dev server (light theme, like the user's
// screenshots): squash gated on ctrl-clicked adjacent commits, drop-confirm checkbox
// layout, and the IDEA-blue default button.
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-log-dialogs.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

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
  // Light theme, like the reference screenshots.
  await win.webContents.executeJavaScript(
    `document.documentElement.dataset.theme = "light"; true`,
  );

  const shot = async (name) => {
    const image = await win.webContents.capturePage();
    mkdirSync(outDir, { recursive: true });
    const p = join(outDir, name);
    writeFileSync(p, image.toPNG());
    return p;
  };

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
    await wait(1400);
    return "opened";
  };

  await openDrawer();
  const rowsInfo = await win.webContents.executeJavaScript(
    `[...document.querySelectorAll(".nd-log-commit")].length`,
  );

  // --- Phase A: single selection → squash DISABLED, then open the drop dialog
  // from the SAME menu session (no Esc in between, Esc also closes the drawer).
  await win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll(".nd-log-commit")];
    rows[2]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(300);
  const ctxSingle = await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelectorAll(".nd-log-commit")[2];
    if (!row) return "no-row";
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
      clientX: Math.round(r.left + 120), clientY: Math.round(r.top + 10),
    }));
    return "dispatched";
  })()`);
  await wait(600);
  const menuSingle = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll(".nd-context-menu-item")];
    const squash = items.find((b) => (b.textContent ?? "").includes("压缩"));
    if (!squash) return { found: false, count: items.length };
    return { found: true, disabled: Boolean(squash.disabled), title: squash.title || null };
  })()`);
  win.show();
  await wait(600);
  const p2 = await shot("log-squash-disabled-light.png");

  // Drop-confirm dialog from the same menu (checkbox layout + blue default button).
  const dropOpened = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll(".nd-context-menu-item")];
    const drop = items.find((b) => (b.textContent ?? "").includes("删除提交"));
    if (!drop) return "no-drop-item";
    drop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    return "opened";
  })()`);
  await wait(700);
  const dropDialog = await win.webContents.executeJavaScript(`(() => {
    const dlg = document.querySelector(".nd-git-prompt-dialog");
    if (!dlg) return { open: false };
    const label = dlg.querySelector(".nd-git-drop-dontask");
    const cb = label?.querySelector("input");
    const st = cb ? getComputedStyle(cb) : null;
    return {
      open: true,
      title: dlg.querySelector("h2")?.textContent?.trim() ?? null,
      question: dlg.querySelector(".nd-git-drop-question")?.textContent?.trim() ?? null,
      checkboxWidth: st?.width ?? null,
      labelLayout: label ? getComputedStyle(label).display : null,
      okCls: [...dlg.querySelectorAll("footer button")].map((b) => ({ t: b.textContent.trim(), cls: b.className })),
    };
  })()`);
  const p3 = await shot("log-drop-dialog-light.png");

  // --- Phase B: ctrl-click two adjacent rows → squash ENABLED → open its dialog.
  await win.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`,
  );
  await wait(400);
  await openDrawer();
  // A parallel session's HMR can reload the page mid-probe; wait for rows to exist.
  let rowsReady = 0;
  for (let i = 0; i < 10 && rowsReady < 2; i += 1) {
    rowsReady = await win.webContents.executeJavaScript(
      `[...document.querySelectorAll(".nd-log-commit")].length`,
    );
    if (rowsReady < 2) {
      await wait(600);
      await openDrawer();
    }
  }
  const pickedInfo = await win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll(".nd-log-commit")];
    if (rows.length < 2) return "not-enough-rows:" + rows.length;
    for (const row of rows.slice(0, 2)) {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    }
    return "picked2";
  })()`);
  await wait(400);
  const chip = await win.webContents.executeJavaScript(
    `document.querySelector(".nd-log-chip")?.textContent?.trim() ?? null`,
  );
  const ctx = await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector(".nd-log-commit");
    if (!row) return "no-row";
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
      clientX: Math.round(r.left + 120), clientY: Math.round(r.top + 10),
    }));
    return "dispatched";
  })()`);
  await wait(600);
  const menuMulti = await win.webContents.executeJavaScript(`(() => {
    const menu = document.querySelector(".nd-context-menu");
    if (!menu) return { open: false };
    return [...menu.querySelectorAll(".nd-context-menu-item")].map((b) => ({
      label: b.querySelector(".nd-context-menu-item-label")?.textContent ?? "",
      disabled: Boolean(b.disabled),
      title: b.title || null,
    })).filter((i) => i.label.includes("压缩") || i.label.includes("Squash"));
  })()`);
  const squashOpened = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll(".nd-context-menu-item")];
    const squash = items.find((b) => (b.textContent ?? "").includes("压缩"));
    if (!squash) return "no-squash-item";
    if (squash.disabled) return "disabled";
    squash.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    return "opened";
  })()`);
  await wait(700);
  const squashDialog = await win.webContents.executeJavaScript(`(() => {
    const dlg = document.querySelector(".nd-git-prompt-dialog");
    if (!dlg) return { open: false };
    const input = dlg.querySelector(".nd-git-prompt-input");
    const st = getComputedStyle(input);
    return {
      open: true,
      title: dlg.querySelector("h2")?.textContent?.trim() ?? null,
      inputValue: input?.value ?? null,
      inputBorder: st.borderTopWidth + " " + st.borderTopStyle,
      inputRadius: st.borderRadius,
      okText: [...dlg.querySelectorAll("footer button")].map((b) => ({ t: b.textContent.trim(), cls: b.className, disabled: b.disabled })),
      note: dlg.querySelector(".nd-git-prompt-note")?.textContent?.trim() ?? null,
    };
  })()`);
  const p1 = await shot("log-squash-dialog-light.png");

  process.stdout.write(
    [
      `rows=${rowsInfo}`,
      `ctxSingle=${ctxSingle} squashSingle=${JSON.stringify(menuSingle)}`,
      `dropOpened=${dropOpened} ${JSON.stringify(dropDialog, null, 1)}`,
      `picked=${pickedInfo} chip=${JSON.stringify(chip)}`,
      `ctx=${ctx} squashMulti=${JSON.stringify(menuMulti)}`,
      `squashOpened=${squashOpened} ${JSON.stringify(squashDialog, null, 1)}`,
      `shots=${[p1, p2, p3].join(",")}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 8), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
