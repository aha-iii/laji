// From apps/laji-agent: npx electron --headless scripts/perf-probe-activity-clock.cjs
// Tests DOM churn in a real renderer. This does not measure native memory.
const assert = require("node:assert/strict");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");

async function probe() {
  const { createElement } = require("react");
  const { createRoot } = require("react-dom/client");
  const { flushSync } = require("react-dom");
  const { ActivityStreamFeed } = require("@laji/ui/components/ActivityStreamFeed");
  const root = createRoot(document.querySelector("main"));
  const tool = {
    kind: "tool", state: "ok", startedAtMs: Date.now() - 3000,
    durationMs: 100, output: "", outputBytes: 0,
  };
  const content = Array.from({ length: 18 }, (_, i) => "const x" + i + " = 1;").join("\n");
  const writes = Array.from({ length: 10 }, (_, i) => ({
    ...tool, id: "w" + i, callId: "w" + i, toolName: "builtin:write_file",
    argumentsJson: JSON.stringify({ path: "foo" + i + ".ts", content }),
  }));
  const shell = {
    ...tool, id: "s", callId: "s", toolName: "builtin:run_terminal", state: "running",
    argumentsJson: JSON.stringify({ command: "echo example", timeout_ms: 60000 }),
  };
  function paint() {
    flushSync(() => root.render(createElement(ActivityStreamFeed, {
      runId: "r", items: [...writes, { ...shell }], terminal: false, live: true, finalAssistantId: null,
    })));
  }
  const label = () => document.querySelector(".shell-harness-summary .harness-stream-meta")?.textContent;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  paint();
  await delay(300);
  const lines = [...document.querySelectorAll(".file-diff-code")];
  const start = label();
  let edits = 0;
  const observer = new MutationObserver((records) => {
    edits += records.filter((r) => r.target.classList?.contains("file-diff-code")).length;
  });
  observer.observe(document.body, { subtree: true, childList: true });
  await delay(3200);
  const end = label();
  const ticks = edits;
  edits = 0;
  for (let i = 0; i < 10; i++) {
    paint();
    await delay(25);
  }
  observer.disconnect();
  const current = document.querySelectorAll(".file-diff-code");
  const stable = current.length === lines.length && lines.every((line, i) => line === current[i]);
  writes[0] = { ...writes[0], argumentsJson: JSON.stringify({ path: "foo0.ts", content: "const changed = 2;" }) };
  paint();
  const changed = document.querySelector(".file-diff-code")?.textContent.includes("changed");
  root.unmount();
  return { lines: lines.length, start, end, ticks, updates: edits, stable, changed };
}

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");
app.whenReady().then(async () => {
  const bundle = await build({
    stdin: { contents: "window.result = (" + probe.toString() + ")()", resolveDir: __dirname },
    bundle: true, write: false, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".svg": "dataurl", ".css": "empty" },
  });
  const win = new BrowserWindow({
    show: false, webPreferences: { backgroundThrottling: false, partition: "activity-clock" },
  });
  await win.loadURL("data:text/html,<main></main>");
  const result = await win.webContents.executeJavaScript(bundle.outputFiles[0].text + "\nwindow.result");
  console.log(result);
  assert.equal(result.lines, 180);
  assert.ok(result.start && result.end && result.start !== result.end);
  assert.equal(result.ticks, 0);
  assert.equal(result.updates, 0);
  assert.ok(result.stable && result.changed);
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
