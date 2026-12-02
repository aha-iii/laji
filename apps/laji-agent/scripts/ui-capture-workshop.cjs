// One-off: capture the Workshop (创意工坊) view from the Vite dev server with the
// stub-bridge preload. Loads http://127.0.0.1:5174, clicks the 创意工坊 sidebar
// entry, waits for the market grid, screenshots, and reports renderer errors.
// Run from the mirror: electron scripts/ui-capture-workshop.cjs
const { BrowserWindow, app, session } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const out = process.env.NERVE_UI_OUT ?? join(appRoot, "docs/screenshots/workshop-dev.png");
const problems = [];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    show: false,
    webPreferences: {
      preload: join(__dirname, "ui-capture", "preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      paintWhenInitiallyHidden: true,
    },
  });

  win.webContents.on("console-message", (event) => {
    const level = typeof event === "object" && event !== null && "level" in event ? event.level : "";
    const message = typeof event === "object" && event !== null && "message" in event ? event.message : String(event);
    console.log(`[ui] ${String(message).slice(0, 300)}`);
    if (level === "error" || level === 3) problems.push(String(message));
  });
  win.webContents.on("render-process-gone", (_e, details) => console.log(`[gone] ${details.reason}`));
  win.webContents.on("render-process-gone", (_e, details) => problems.push(`renderer gone: ${details.reason}`));

  await win.loadURL("http://127.0.0.1:5174/");
  await new Promise((r) => setTimeout(r, 3500));

  // Open the workshop from the sidebar (match by visible text).
  const clicked = await win.webContents.executeJavaScript(`(() => {
    const nodes = [...document.querySelectorAll("button, [role='button'], a, .nd-side-item, [class*='side'] *")];
    const el = nodes.find((n) => (n.textContent || "").trim().startsWith("\u521b\u610f\u5de5\u574a"));
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!clicked) problems.push("workshop sidebar entry not found");
  await new Promise((r) => setTimeout(r, 2500));

  let state = null;
  try {
    state = await win.webContents.executeJavaScript(`(() => ({
    panel: document.querySelector(".nd-workshop-srcpanel") !== null,
    rows: document.querySelectorAll(".nd-workshop-srcrow").length,
    manage: [...document.querySelectorAll(".nd-workshop-srclink")].some((b) => (b.textContent || "").includes("\u7ba1\u7406\u6765\u6e90")),
    grid: document.querySelectorAll(".nd-skill-tile").length,
    title: document.querySelector(".nd-workshop-title")?.textContent ?? null,
    // Pre-flight verdicts: runtime plugins must lose the ＋, convertible ones keep it.
    blocked: document.querySelectorAll(".nd-skill-tile-market.unavailable").length,
    blockedChips: document.querySelectorAll(".nd-skill-tile-add.unavailable").length,
    slowAdd: [...document.querySelectorAll(".nd-skill-tile-market")].filter((t) => (t.textContent || "").includes("angelina") && t.querySelector(".nd-skill-tile-add:not(.unavailable)")).length,
    winTiles: [...document.querySelectorAll(".nd-skill-tile-market")].filter((t) => (t.textContent || "").includes("win-notify")).length,
  }))()`);
  } catch (e) {
    console.log("state query failed:", String(e).slice(0, 300));
    console.log("alive:", await win.webContents.executeJavaScript("!!document.querySelector('.nd-root')").catch(() => "dead"));
  }
  if (state) process.stdout.write(`state: ${JSON.stringify(state)}\n`);
  if (!state.panel) problems.push("source panel missing");
  if (!state.manage) problems.push("manage-sources action missing");

  const image = await win.webContents.capturePage();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, image.toPNG());
  process.stdout.write(`captured ${out} (${image.getSize().width}x${image.getSize().height})\n`);


  // Second shot: the pager at real-market scale (chips strip is in shot one).
  const pager = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(".nd-workshop-pager");
    if (!el) return JSON.stringify({ pager: false });
    el.scrollIntoView({ block: "center" });
    return JSON.stringify({
      pager: true,
      info: (() => {
        const box = el.querySelector(".nd-workshop-pagerinput");
        const of = el.querySelector(".nd-workshop-pagerof");
        return box ? box.value + " " + (of?.textContent ?? "") : "";
      })(),
      total: el.querySelector(".nd-workshop-pagertotal")?.textContent ?? "",
      chips: [...document.querySelectorAll(".nd-skills-category-tab")].map((e) => e.textContent),
      chipsBox: (() => {
        const box = document.querySelector(".nd-skills-category-scroll");
        if (!box) return null;
        const r = box.getBoundingClientRect();
        return { top: Math.round(r.top), height: Math.round(r.height), scrollable: box.scrollWidth > box.clientWidth + 1 };
      })(),
    });
  })()`);
  process.stdout.write(`pager: ${pager}\n`);
  // Offscreen windows keep the previous frame until told to repaint.
  win.showInactive();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 900));
  const shotPager = await win.webContents.capturePage();
  writeFileSync(out.replace(/\.png$/, "-pager.png"), shotPager.toPNG());
  process.stdout.write(`captured ${out.replace(/\.png$/, "-pager.png")}\n`);

  // Counts must track the search box: type a query and every number (source
  // rows, 全部 row, chips) has to narrow with it.
  const searchStep = await win.webContents.executeJavaScript(`(async () => {
    const input = document.querySelector(".nd-skills-hub-search input");
    if (!input) return JSON.stringify({ input: false });
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    const snap = () => ({
      all: document.querySelector(".nd-workshop-srcrow .nd-workshop-srccount")?.textContent ?? "",
      chips: [...document.querySelectorAll(".nd-skills-category-tab")].map((e) => e.textContent),
      tiles: document.querySelectorAll(".nd-skill-tile").length,
    });
    const before = snap();
    document.querySelector(".nd-workshop-hub")?.scrollTo?.(0, 0);
    setter.call(input, "fixture");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    return JSON.stringify({ input: true, before, after: snap() });
  })()`);
  process.stdout.write(`search: ${searchStep}\n`);
  win.showInactive();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 700));
  const shotSearch = await win.webContents.capturePage();
  writeFileSync(out.replace(/\.png$/, "-search.png"), shotSearch.toPNG());
  process.stdout.write(`captured ${out.replace(/\.png$/, "-search.png")}\n`);
  // Clear the query for the remaining shots.
  const cleared = await win.webContents.executeJavaScript(`(async () => {
    const input = document.querySelector(".nd-skills-hub-search input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    return document.querySelector(".nd-workshop-srcrow .nd-workshop-srccount")?.textContent ?? "";
  })()`);
  process.stdout.write(`search cleared, 全部 back to ${cleared}\n`);

  // Third: flip a page, then filter by category — both must reset page 1 → 2 and
  // narrow the grid. Reported, not asserted, so a layout tweak never fails CI.
  const interact = await win.webContents.executeJavaScript(`(async () => {
    const tiles = () => [...document.querySelectorAll(".nd-skill-tile")].map((e) => e.textContent);
    const info = () => {
      const box = document.querySelector(".nd-workshop-pagerinput");
      const of = document.querySelector(".nd-workshop-pagerof");
      return box ? box.value + " " + (of?.textContent ?? "") : "";
    };
    const firstBefore = tiles()[0];
    [...document.querySelectorAll(".nd-workshop-pagerbtn")].pop()?.click();
    await new Promise((r) => setTimeout(r, 350));
    const afterNext = { info: info(), changed: tiles()[0] !== firstBefore };
    const cat = document.querySelectorAll(".nd-skills-category-tab")[1];
    const catName = cat?.textContent ?? "";
    cat?.click();
    await new Promise((r) => setTimeout(r, 350));
    return JSON.stringify({ afterNext, catName, afterCat: { info: info(), tiles: tiles().length } });
  })()`);
  process.stdout.write(`interact: ${interact}\n`);

  // Clear the category filter so the dialog shot shows the unfiltered market.
  await win.webContents.executeJavaScript(`(() => {
    const all = document.querySelector(".nd-skills-category-tab");
    if (all && !all.classList.contains("active")) all.click();
    return true;
  })()`);

  // Plugin detail dialog: external rows must show the facts block + keywords and
  // offer 打开仓库 instead of a dead install button.
  const detail = await win.webContents.executeJavaScript(`(async () => {
    const tile = [...document.querySelectorAll(".nd-skill-tile-market")].find((n) =>
      (n.textContent || "").includes("dsh-fixture-"),
    );
    tile?.click();
    await new Promise((r) => setTimeout(r, 400));
    const box = document.querySelector(".nd-team-detail-dialog");
    // Fault reports must paint above the dialog scrim (.nd-overlay, 240). Probe a
    // notification stack in its real home and ask the compositor who wins.
    const layer = (() => {
      const root = document.querySelector(".nd-root") || document.body;
      const wrap = document.createElement("div");
      wrap.className = "nd-notifs";
      wrap.innerHTML = '<div class="nd-notif" style="height:40px;display:block">probe</div>';
      root.appendChild(wrap);
      const card = wrap.firstElementChild;
      const r = card.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const overlay = document.querySelector(".nd-overlay");
      const out = {
        notifZ: getComputedStyle(wrap).zIndex,
        overlayZ: overlay ? getComputedStyle(overlay).zIndex : "none",
        onTop: Boolean(hit) && wrap.contains(hit),
      };
      wrap.remove();
      return out;
    })();
    const out = {
      open: !!box,
      facts: [...document.querySelectorAll(".nd-plugin-facts dt")].map((e) => e.textContent),
      values: [...document.querySelectorAll(".nd-plugin-facts dd")].map((e) => (e.textContent || "").trim()),
      keywords: [...document.querySelectorAll(".nd-plugin-keywords .nd-skill-tile-tag")].map((e) => e.textContent),
      note: (document.querySelector(".nd-plugin-note")?.textContent || "").slice(0, 30),
      cta: (document.querySelector(".nd-confirm-actions .nd-confirm-btn")?.textContent || "").trim(),
      extButtons: document.querySelectorAll(".nd-skill-tile-add.ext").length,
      installButtons: document.querySelectorAll(".nd-skill-tile-add:not(.ext)").length,
      layer,
    };
    return JSON.stringify(out);
  })()`);
  process.stdout.write(`detail: ${detail}\n`);
  win.showInactive();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 800));
  const shotDetail = await win.webContents.capturePage();
  writeFileSync(out.replace(/\.png$/, "-detail.png"), shotDetail.toPNG());
  process.stdout.write(`captured ${out.replace(/\.png$/, "-detail.png")}\n`);

  // Visual proof for the layering fix: a fault balloon must paint over the open
  // dialog's scrim instead of dimming into it.
  await win.webContents.executeJavaScript(`(() => {
    const root = document.querySelector(".nd-root") || document.body;
    const wrap = document.createElement("div");
    wrap.className = "nd-notifs";
    wrap.id = "nd-notif-probe";
    wrap.innerHTML = '<div class="nd-notif"><span class="nd-notif-icon">!</span><div class="nd-notif-body"><div class="nd-notif-title">\\u793a\\u4f8b\\uff1a\\u9519\\u8bef\\u63d0\\u793a\\u5728\\u5f39\\u5c42\\u4e4b\\u4e0a</div><div class="nd-notif-detail">notif z 2147483000 > overlay z 240</div></div></div>';
    root.appendChild(wrap);
    return true;
  })()`);
  win.showInactive();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 700));
  const shotNotif = await win.webContents.capturePage();
  writeFileSync(out.replace(/\.png$/, "-notif.png"), shotNotif.toPNG());
  process.stdout.write(`captured ${out.replace(/\.png$/, "-notif.png")}\n`);
  await win.webContents.executeJavaScript(`(() => {
    document.getElementById("nd-notif-probe")?.remove();
    return true;
  })()`);
  await win.webContents.executeJavaScript(`(() => {
    document.querySelector(".nd-team-detail-hero .icon-btn")?.click();
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 300));

  // Last shot: the sources dialog (add/remove/enable + per-source health).
  await win.webContents.executeJavaScript(`(() => {
    const link = [...document.querySelectorAll(".nd-workshop-srclink")].find((b) => (b.textContent || "").indexOf("\u7ba1\u7406\u6765\u6e90") >= 0);
    if (link) link.click();
    return !!link;
  })()`);
  // Offscreen windows only composite on invalidate: force a repaint before shooting
  // the modal, otherwise the second capture returns the previous frame.
  win.showInactive();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 1500));
  const dialog = await win.webContents.executeJavaScript(`JSON.stringify({
    open: !!document.querySelector(".nd-psrc"),
    rows: document.querySelectorAll(".nd-psrc-row").length,
    pills: [...document.querySelectorAll(".nd-psrc-pill")].map((e) => e.textContent),
    names: [...document.querySelectorAll(".nd-psrc-label")].map((e) => e.textContent),
    marks: [...document.querySelectorAll(".nd-psrc-badge")].map((e) => e.textContent),
  })`);
  process.stdout.write(`dialog: ${dialog}\n`);
  const shot2 = await win.webContents.capturePage();
  writeFileSync(out.replace(/\.png$/, "-sources.png"), shot2.toPNG());
  process.stdout.write(`captured ${out.replace(/\.png$/, "-sources.png")}\n`);

  // Install flow: an external row must install (not open a repo), and the click
  // has to leave visible feedback — the complaint was a grey button and nothing.
  const installFlow = await win.webContents.executeJavaScript(`(async () => {
    document.querySelector(".nd-psrc-head .icon-btn")?.click();
    await new Promise((r) => setTimeout(r, 350));
    const tile = [...document.querySelectorAll(".nd-skill-tile-market")].find((n) =>
      (n.textContent || "").includes("dsh-fixture-"),
    );
    tile?.click();
    await new Promise((r) => setTimeout(r, 400));
    const cta = document.querySelector(".nd-confirm-actions .nd-confirm-btn");
    const ctaText = (cta?.textContent || "").trim();
    cta?.click();
    await new Promise((r) => setTimeout(r, 600));
    return JSON.stringify({
      ctaText,
      dialogClosed: !document.querySelector(".nd-team-detail-dialog"),
      toast: (document.querySelector(".nd-toast")?.textContent || "").slice(0, 30),
      view: (document.querySelector(".nd-cap-hub-segment button.active")?.textContent || "").slice(0, 10),
    });
  })()`);
  process.stdout.write(`install: ${installFlow}\n`);

  for (const p of problems) process.stderr.write(`problem: ${p}\n`);
  app.exit(problems.length === 0 ? 0 : 1);
});
