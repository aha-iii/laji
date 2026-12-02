const { BrowserWindow, app } = require("electron");
const { join, resolve } = require("node:path");
const appRoot = resolve(__dirname, "..");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1560, height: 940, show: false, webPreferences: {
    preload: join(appRoot, "scripts/ui-capture/preload.cjs"), contextIsolation: true, sandbox: false } });
  await win.loadFile(join(appRoot, "dist/renderer/index.html"));
  await new Promise((r) => setTimeout(r, 2400));
  win.show();
  await new Promise((r) => setTimeout(r, 600));
  await win.webContents.executeJavaScript("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true })); true");
  await new Promise((r) => setTimeout(r, 400));
  await win.webContents.executeJavaScript(`(() => { const b=[...document.querySelectorAll(".nd-strip-btn")].find((x)=>(x.dataset.tip??"").includes("Git")); if(b) b.click(); return true; })()`);
  await new Promise((r) => setTimeout(r, 800));
  const state = await win.webContents.executeJavaScript(`(() => {
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const topbar = document.querySelector(".nd-topbar");
    const zones = [...document.querySelectorAll(".nd-topbar-zone")].map((z) => ({ cls: z.className, ...rect(z) }));
    const cols = [".nd-shell", ".nd-column", ".nd-sidebar", ".nd-workbench", ".nd-topbar-title", ".nd-topbar-zone--right", ".nd-branch-chip"]
      .map((s) => ({ s, ...rect(document.querySelector(s)) }));
    const chip = document.querySelector(".nd-branch-chip");
    const chain = [];
    let el = chip;
    for (let i = 0; i < 6 && el; i += 1) { chain.push(el.className || el.tagName); el = el.parentElement; }
    const rightZone = document.querySelector(".nd-topbar-zone--right");
    const rightKids = rightZone ? [...rightZone.children].map((k) => ({ cls: k.className, ...rect(k) })) : [];
    const zoneCs = rightZone ? getComputedStyle(rightZone) : null;
    return { topbar: rect(topbar), zones, cols, chipChain: chain, rightKids,
      rightCS: zoneCs ? { minWidth: zoneCs.minWidth, width: zoneCs.width, flex: zoneCs.flex } : null };
  })()`);
  require("node:fs").writeFileSync("topbar-probe.json", JSON.stringify(state, null, 1));
  app.exit(0);
});
