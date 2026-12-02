// Verify the Git log ROW layout on the LIVE dev server (light theme):
//   · one grid line per commit (no wrapped/串列 rows) even with badges present
//   · `new` badge on unpushed rows, `压缩` badge on the squash result
//   · refs collapse into a `+N` chip when the list does not fit
//   · hovering the squash badge / the `+N` chip opens the dark hover card
// Run: env -u ELECTRON_RUN_AS_NODE <electron> scripts/ui-capture-log-rows.cjs
const { BrowserWindow, app } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
const outDir = process.env.NERVE_UI_OUT_DIR ?? "D:/workspace/waf/.workbuddy/scratch/landing-verify";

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
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = "light"; true`);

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
    await wait(1600);
    return "opened";
  };

  await openDrawer();
  for (let i = 0; i < 10; i += 1) {
    const ready = await win.webContents.executeJavaScript(`Boolean(document.querySelector(".nd-log-commit"))`);
    if (ready) break;
    await wait(700);
    await openDrawer();
  }

  const rows = await win.webContents.executeJavaScript(`(() => {
    const list = [...document.querySelectorAll(".nd-log-commit")];
    return list.slice(0, 4).map((row) => {
      const pop = row.querySelector(".nd-log-pop--squash, .nd-log-pop--refs");
      return {
        subject: row.querySelector(".nd-log-subject-text")?.textContent ?? null,
        // A row must stay a single grid line: 3px + 16px + 3px = 22px unless a
        // stray cell wrapped onto a second track.
        height: row.getBoundingClientRect().height,
        gridTracks: getComputedStyle(row).gridTemplateColumns.split(" ").length,
        // In-flow children = subject + refs + author + date (dot is absolute).
        cells: [...row.children].filter((c) => getComputedStyle(c).position !== "absolute").length,
        newBadge: row.querySelector(".nd-log-new")?.textContent ?? null,
        squashBadge: row.querySelector(".nd-log-squash")?.textContent ?? null,
        inlineRefs: [...row.querySelectorAll(".nd-log-ref:not(.nd-log-ref--more)")].map((r) => r.textContent),
        moreChip: row.querySelector(".nd-log-ref--more")?.textContent ?? null,
        popItems: pop ? pop.querySelectorAll(".nd-log-pop-item").length : 0,
        popDisplay: pop ? getComputedStyle(pop).display : null,
        commitSwatchRadius: pop?.querySelector(".nd-log-pop-ic--commit")
          ? getComputedStyle(pop.querySelector(".nd-log-pop-ic--commit")).borderRadius
          : null,
        refSwatchRadius: pop?.querySelector(".nd-log-pop-ic--head")
          ? getComputedStyle(pop.querySelector(".nd-log-pop-ic--head")).borderRadius
          : null,
      };
    });
  })()`);

  const squashText = await win.webContents.executeJavaScript(`(() => {
    const pop = document.querySelector(".nd-log-pop--squash");
    if (!pop) return null;
    return {
      head: pop.querySelector(".nd-log-pop-head")?.textContent ?? null,
      items: [...pop.querySelectorAll(".nd-log-pop-item")].map((i) => i.textContent.trim()),
      more: pop.querySelector(".nd-log-pop-more")?.textContent ?? null,
      ts: pop.querySelector(".nd-log-pop-ts")?.textContent ?? null,
    };
  })()`);

  mkdirSync(outDir, { recursive: true });

  // Hover checks: CSS :hover can only be driven by a real pointer move, so send one
  // to the centre of the badge / chip and read the card back.
  const hover = async (selector, shot) => {
    const box = await win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (box === null) return "missing";
    win.webContents.sendInputEvent({ type: "mouseMove", x: box.x, y: box.y });
    await wait(400);
    const state = await win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const pop = el?.parentElement?.querySelector(".nd-log-pop") ?? null;
      return pop ? { display: getComputedStyle(pop).display, rect: pop.getBoundingClientRect().toJSON() } : null;
    })()`);
    if (shot !== null) {
      const image = await win.webContents.capturePage();
      writeFileSync(join(outDir, shot), image.toPNG());
    }
    return state;
  };

  win.show();
  await wait(600);
  const baseShot = join(outDir, "log-rows-light.png");
  writeFileSync(baseShot, (await win.webContents.capturePage()).toPNG());

  const squashHover = await hover(".nd-log-squash", "log-rows-squash-hover.png");
  const refsHover = await hover(".nd-log-ref--more", "log-rows-refs-hover.png");

  // Row-click must still work with the badges inside the subject cell (state is
  // async, so poll after the click instead of reading in the same tick).
  await win.webContents.executeJavaScript(`(() => {
    document.querySelector(".nd-log-commit")?.click();
    return true;
  })()`);
  await wait(200);
  const clickState = await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector(".nd-log-commit");
    return { selected: row.classList.contains("selected"), picked: row.classList.contains("picked") };
  })()`);

  process.stdout.write(
    [
      `rows=${JSON.stringify(rows, null, 1)}`,
      `squashCard=${JSON.stringify(squashText)}`,
      `squashHover=${JSON.stringify(squashHover)}`,
      `refsHover=${JSON.stringify(refsHover)}`,
      `click=${JSON.stringify(clickState)}`,
      `shots=${baseShot}`,
      errors.length ? `rendererErrors=${JSON.stringify(errors.slice(0, 6), null, 1)}` : "rendererErrors=none",
    ].join("\n") + "\n",
  );
  app.exit(0);
});
