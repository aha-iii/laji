// Probe the "white mask" over the yoyo-wallpaper chat column:
// elementsFromPoint at several spots, report the ancestor chain with
// computed background / border-radius so the overlay element can be named.
const { BrowserWindow, app } = require("electron");

const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";

app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1300,
    height: 820,
    show: false,
    webPreferences: {
      preload: require("node:path").join(__dirname, "ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      paintWhenInitiallyHidden: true,
    },
  });
  await win.loadURL(devUrl);
  await wait(4500);

  const report = await win.webContents.executeJavaScript(`(() => {
    const pts = [
      ["wash-center", Math.round(innerWidth * 0.5), Math.round(innerHeight * 0.42)],
      ["wash-upper", Math.round(innerWidth * 0.62), Math.round(innerHeight * 0.2)],
      ["wash-right-edge", Math.round(innerWidth * 0.9), Math.round(innerHeight * 0.42)],
    ];
    const out = { points: [], rootAttrs: {} };
    const de = document.documentElement;
    out.rootAttrs = {
      skin: de.getAttribute("data-workbench-skin"),
      accent: de.getAttribute("data-skin-accent"),
      wallpaper: de.getAttribute("data-skin-wallpaper"),
      wallpaperVar: getComputedStyle(de).getPropertyValue("--laji-skin-wallpaper").slice(0, 40),
    };
    for (const [name, x, y] of pts) {
      const els = document.elementsFromPoint(x, y).slice(0, 14);
      out.points.push({
        name, x, y,
        chain: els.map((el) => {
          const cs = getComputedStyle(el);
          return {
            tag: el.tagName.toLowerCase(),
            cls: typeof el.className === "string" ? el.className.slice(0, 90) : "",
            bg: cs.backgroundColor,
            bgImg: cs.backgroundImage === "none" ? "" : cs.backgroundImage.slice(0, 60),
            radius: cs.borderRadius,
            pos: cs.position,
            z: cs.zIndex,
          };
        }),
      });
    }
    return out;
  })()`);

  console.log(JSON.stringify(report, null, 1));
  app.exit(0);
}).catch((e) => {
  console.error("probe-failed", e);
  app.exit(1);
});
