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
  { file: "review-dark.png", scenario: "review", theme: "dark", locale: "zh-CN", show: true },
  { file: "review-light.png", scenario: "review", theme: "light", locale: "zh-CN", show: true },
];

let failed = 0;
for (const shot of SHOTS) {
  const env = {
    ...process.env,
    NERVE_UI_OUT: join(outDir, shot.file),
    NERVE_UI_SCENARIO: shot.scenario,
    NERVE_UI_THEME: shot.theme,
    NERVE_UI_LOCALE: shot.locale,
    NERVE_UI_SHOW: shot.show ? "1" : "0",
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
