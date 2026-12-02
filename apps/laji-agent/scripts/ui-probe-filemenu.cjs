// Probe: right-click a harness activity-stream row (Write / Explore) → does the
// file-path menu appear with the four items? Renders a real React tree through the
// app's own module graph (Vite dev server), not a hand-built DOM.
//
// Usage: env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe scripts/ui-probe-filemenu.cjs
const { BrowserWindow, app } = require("electron");
const { join, resolve } = require("node:path");

const appRoot = resolve(__dirname, "..");
const devUrl = process.env.NERVE_UI_URL ?? "http://127.0.0.1:5174/";
app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1560,
    height: 940,
    show: false,
    titleBarStyle: "hidden",
    titleBarOverlay: { height: 40 },
    webPreferences: {
      preload: join(appRoot, "scripts/ui-capture/preload.cjs"),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });
  const logs = [];
  win.webContents.on("console-message", (e) => logs.push(String(e.message ?? e)));

  await win.loadURL(devUrl);
  await wait(5000);

  const report = await win.webContents.executeJavaScript(`(async () => {
    const out = { steps: [] };
    // Resolve modules through the dev server's own resolution: ask Vite to transform
    // the app entry and reuse its module registry via dynamic import on a real URL.
    const mount = document.createElement("div");
    mount.id = "probe-mount";
    document.body.appendChild(mount);
    try {
      const rm = await import("/@id/react");
      const React = rm.createElement ? rm : (rm.default ?? rm);
      const rd = await import("/@id/react-dom/client");
      const createRoot = rd.createRoot ?? rd.default?.createRoot ?? rd.default;
      const row = await import("/@fs/D:/workspace/waf/Nerve-agent/Laji/packages/laji-ui/src/components/HarnessStreamRow.tsx");
      const bus = await import("/@fs/D:/workspace/waf/Nerve-agent/Laji/packages/laji-ui/src/components/FilePathMenuBus.tsx");
      out.steps.push("modules ok");
      const model = {
        cat: "write", tagLabel: "Write", verb: "编辑文件", name: "ui-styles.css",
        path: "packages/laji-ui/src/ui-styles.css", meta: "+14 −4", live: false,
        statAdded: 14, statRemoved: 4,
      };
      let opened = null;
      bus.setFilePathMenuHandlers({
        onOpenFile: (p, m) => { opened = p + "|" + m; },
        onCopyFilePath: () => {},
      });
      const root = createRoot(mount);
      root.render(React.createElement(React.Fragment, null,
        React.createElement(row.HarnessStreamRow, { model, onOpenPath: () => {}, onPathContextMenu: bus.openFilePathMenu }),
        React.createElement(bus.GlobalFilePathMenu, null),
      ));
      await new Promise((r) => setTimeout(r, 600));
      const target = mount.querySelector(".harness-stream-path") ?? mount.querySelector(".harness-stream-row");
      out.steps.push("row rendered: " + (target !== null));
      if (target) {
        const r = target.getBoundingClientRect();
        const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 60, clientY: r.y + r.height / 2 });
        target.dispatchEvent(ev);
        await new Promise((res) => setTimeout(res, 400));
        const menu = document.querySelector(".file-path-context-menu");
        out.menuShown = menu !== null;
        out.menuText = menu ? menu.innerText.replace(/\\n/g, " / ") : null;
        out.itemCount = menu ? menu.querySelectorAll(".file-path-context-menu-item").length : 0;
        const diffBtn = menu ? Array.from(menu.querySelectorAll(".file-path-context-menu-item")).find((b) => b.textContent.includes("显示差异") || b.textContent.includes("Show Diff")) : null;
        out.diffLabel = diffBtn ? diffBtn.textContent : null;
        if (diffBtn) { diffBtn.click(); await new Promise((res) => setTimeout(res, 200)); out.openedAfterClick = opened; }
      }
    } catch (e) {
      out.error = String(e);
    }
    return out;
  })()`);

  console.log(JSON.stringify(report, null, 2));
  const interesting = logs.filter((l) => l.includes("file-menu") || /error|Error/.test(l)).slice(-15);
  console.log("--- console ---\n" + interesting.join("\n"));
  app.quit();
});
