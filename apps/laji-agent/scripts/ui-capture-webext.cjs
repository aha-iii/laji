// Capture an externally installed client-side UI plugin running inside Laji.
//
// The whole point of this harness: answer "does the thing actually show up?" with
// a screenshot instead of a promise. It loads the real renderer from the Vite dev
// server, registers the real `laji-plugin://` scheme against an on-disk pack, and
// feeds the plugin list through the stub bridge (`NERVE_UI_WEBEXT`).
//
// Run from the mirror:
//   NERVE_UI_WEBEXT='[...]' NERVE_PLUGIN_PACK=... \
//     env -u ELECTRON_RUN_AS_NODE electron scripts/ui-capture-webext.cjs
const { BrowserWindow, app, protocol } = require("electron");
const { join, resolve } = require("node:path");
const { readFileSync, statSync } = require("node:fs");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");

const appRoot = resolve(__dirname, "..");
const out = process.env.NERVE_UI_OUT ?? join(appRoot, "docs/screenshots/webext-dev.png");
const packRoot = process.env.NERVE_PLUGIN_PACK ?? "";
const problems = [];
const consoleLog = [];

// Must be registered before `app.whenReady()`; the real main process does the same
// in `registerPluginScheme()` so the CSP can allow `script-src laji-plugin:`.
protocol.registerSchemesAsPrivileged([
  { scheme: "laji-plugin", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

app.whenReady().then(async () => {
  // Serve the pack directory the same way main/plugin-protocol.ts does.
  protocol.handle("laji-plugin", async (request) => {
    try {
      const url = new URL(request.url);
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (packRoot === "" || rel.includes("..")) return new Response("forbidden", { status: 403 });
      const target = join(packRoot, rel);
      const body = readFileSync(target);
      const ext = target.split(".").pop().toLowerCase();
      const mime =
        ext === "js"
          ? "text/javascript"
          : ext === "png"
            ? "image/png"
            : ext === "gif"
              ? "image/gif"
              : ext === "json"
                ? "application/json"
                : ext === "mp3"
                  ? "audio/mpeg"
                  : ext === "wav"
                    ? "audio/wav"
                    : "application/octet-stream";
      return new Response(body, { headers: { "content-type": mime } });
    } catch (e) {
      return new Response(`not found: ${e && e.message}`, { status: 404 });
    }
  });

  const win = new BrowserWindow({
    width: 1360,
    height: 880,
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
    const message = typeof event === "object" && event !== null && "message" in event ? event.message : String(event);
    consoleLog.push(String(message).slice(0, 300));
    console.log(`[ui] ${String(message).slice(0, 300)}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => problems.push(`renderer gone: ${details.reason}`));

  await win.loadURL("http://127.0.0.1:5174/");
  // Give the plugin manager time: two rAFs + dynamic import of a 1.1 MB bundle.
  await new Promise((r) => setTimeout(r, 9000));

  const state = await win.webContents.executeJavaScript(`(() => {
    const whaleNodes = [...document.querySelectorAll("[class*='dshwv'], [id*='dshw']")];
    const root = document.getElementById("root");
    const changed = [...document.body.children]
      .filter((n) => n.id !== "root")
      .map((n) => n.tagName + (n.id ? "#" + n.id : "") + (n.className ? "." + String(n.className).split(" ")[0] : ""));
    return {
      injectedFlag: Boolean(window.__dshWhaleWidget),
      whaleNodeCount: whaleNodes.length,
      whaleClasses: [...new Set(whaleNodes.map((n) => String(n.className).split(" ")[0]))].slice(0, 8),
      rootChildCount: root ? root.childElementCount : -1,
      bodyExtraTopLevel: changed.slice(0, 8),
      text: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 240),
    };
  })()`);

  console.log("STATE " + JSON.stringify(state, null, 1));
  console.log("PROBLEMS " + JSON.stringify(problems));
  const hard = consoleLog.filter((m) => /白屏|root|Maximum update|removeChild|not a function/i.test(m));
  console.log("SUSPECT " + JSON.stringify(hard.slice(0, 5)));

  const img = await win.webContents.capturePage();
  mkdirSync(dirname(out), { recursive: true });
  require("node:fs").writeFileSync(out, img.toPNG());
  console.log("SAVED " + out);
  app.quit();
});
