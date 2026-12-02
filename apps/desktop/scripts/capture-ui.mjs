// Renders the built UI with a stub bridge and writes the documentation
// screenshots (docs/screenshots/). Doubles as a renderer smoke test: it fails
// when the app does not mount, logs a console error (CSP violations included) or
// overflows horizontally.
//
//   npm run build && node scripts/capture-ui.mjs
//
// Needs a display; under WSL that is WSLg (DISPLAY set), otherwise xvfb-run.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const harness = join(here, "ui-capture", "main.cjs");
const outDir = join(appRoot, "docs", "screenshots");

if (!existsSync(join(appRoot, "dist", "renderer", "index.html"))) {
  console.error("missing dist/renderer/index.html; run `npm run build` first");
  process.exit(2);
}

const electron = (await import("electron")).default;
if (typeof electron !== "string") {
  console.error("electron binary path unavailable");
  process.exit(2);
}

const SHOTS = [
  { file: "home-dark.png", scenario: "home", theme: "dark", locale: "zh-CN" },
  { file: "chat-dark.png", scenario: "chat", theme: "dark", locale: "zh-CN" },
  { file: "home-light-en.png", scenario: "home", theme: "light", locale: "en" },
  // 断流三态（scene 在 ui-capture/preload.cjs）：重连 / 预算暂停 / 错误分级。
  // 它们靠 `streamState` 与 item 级 `error` 驱动，比 home/chat 多一拍重连计数，给长一点的 settle。
  { file: "stream-reconnecting-dark.png", scenario: "stream-reconnecting", theme: "dark", locale: "zh-CN", settleMs: 3500 },
  { file: "stream-paused-dark.png", scenario: "stream-paused", theme: "dark", locale: "zh-CN", settleMs: 3500 },
  { file: "stream-errors-dark.png", scenario: "stream-errors", theme: "dark", locale: "zh-CN", settleMs: 3500 },
];

let failed = 0;
for (const shot of SHOTS) {
  const env = {
    ...process.env,
    NERVE_UI_OUT: join(outDir, shot.file),
    NERVE_UI_SCENARIO: shot.scenario,
    NERVE_UI_THEME: shot.theme,
    NERVE_UI_LOCALE: shot.locale,
    ...(shot.settleMs === undefined ? {} : { NERVE_UI_SETTLE_MS: String(shot.settleMs) }),
  };
  const args = [harness, "--no-sandbox"];
  const useXvfb = process.platform !== "win32" && !process.env.DISPLAY && spawnSync("which", ["xvfb-run"], { stdio: "ignore" }).status === 0;
  const res = useXvfb ? spawnSync("xvfb-run", ["-a", electron, ...args], { stdio: "inherit", env, cwd: appRoot }) : spawnSync(electron, args, { stdio: "inherit", env, cwd: appRoot });
  const code = res.status ?? 1;
  console.log(`${shot.file}: exit ${code}`);
  if (code !== 0) failed += 1;
}

console.log(failed === 0 ? `\nall ${SHOTS.length} captures clean` : `\n${failed}/${SHOTS.length} captures reported problems`);
process.exit(failed === 0 ? 0 : 1);
