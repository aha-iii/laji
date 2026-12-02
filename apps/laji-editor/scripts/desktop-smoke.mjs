// End-to-end smoke test of the desktop daemon layer against a real
// `lajid`, in an isolated data / config / runtime directory.
//
// Runtime selection (WSL and CI have no display):
//   1. `xvfb-run -a electron dist/smoke.cjs` when xvfb is available;
//   2. `electron dist/smoke.cjs` with ELECTRON_RUN_AS_NODE=1 (no BrowserWindow);
//   3. plain `node dist/smoke.cjs`.
// Force one with `--runtime=xvfb|electron-node|node`.
//
// The harness itself (src/main/smoke.ts) drives the same `DesktopDaemon` the app
// uses: Ping / ListTools / CreateRun / StreamRun / ListRuns / Shutdown.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const bundle = join(appRoot, "dist", "smoke.cjs");
const releaseDir = resolve(appRoot, "..", "..", "target", "release");

const args = process.argv.slice(2);
const requested = (args.find((a) => a.startsWith("--runtime=")) ?? "").split("=")[1] ?? "";
const keepDir = args.includes("--keep");

if (!existsSync(bundle)) {
  console.error(`missing ${bundle}; run \`npm run build:main\` first`);
  process.exit(2);
}
const daemonBinary = join(releaseDir, process.platform === "win32" ? "lajid.exe" : "lajid");
if (!existsSync(daemonBinary)) {
  console.error(`missing ${daemonBinary}; build it with \`cargo build --release -p laji -p lajid\``);
  process.exit(2);
}

function has(cmd) {
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
  return probe.status === 0;
}

const tmp = mkdtempSync(join(tmpdir(), "nerve-desktop-smoke-"));
const dataDir = join(tmp, "data");
const configDir = join(tmp, "config");
const runtimeDir = join(tmp, "run");
const workspace = join(tmp, "ws");
for (const dir of [dataDir, configDir, runtimeDir, workspace]) {
  mkdirSync(dir, { recursive: true });
}

const env = {
  ...process.env,
  LAJI_DATA_DIR: dataDir,
  LAJI_CONFIG_DIR: configDir,
  XDG_RUNTIME_DIR: runtimeDir,
  NERVE_SMOKE_WORKSPACE: workspace,
  NERVE_SMOKE_DAEMON_PATH: daemonBinary,
  NERVE_DESKTOP_VERBOSE: "1",
};
// No credentials: the run is expected to fail at the first model call, which is
// exactly what exercises CreateRun → StreamRun → terminal status end to end.
delete env.LAJI_API_KEY;
delete env.OPENAI_API_KEY;
delete env.ANTHROPIC_API_KEY;

let runtime = requested;
if (runtime === "") {
  runtime = process.platform !== "win32" && has("xvfb-run") ? "xvfb" : "electron-node";
}

let command;
let commandArgs;
if (runtime === "node") {
  command = process.execPath;
  commandArgs = [bundle];
} else {
  const electron = (await import("electron")).default;
  if (typeof electron !== "string") {
    console.error("electron binary path unavailable; falling back to node");
    command = process.execPath;
    commandArgs = [bundle];
    runtime = "node";
  } else if (runtime === "xvfb") {
    command = "xvfb-run";
    commandArgs = ["-a", electron, bundle];
  } else {
    command = electron;
    commandArgs = [bundle];
    env.ELECTRON_RUN_AS_NODE = "1";
  }
}

console.log(`runtime: ${runtime}`);
console.log(`command: ${command} ${commandArgs.join(" ")}`);
console.log(`data dir: ${dataDir}`);
console.log(`workspace: ${workspace}`);
console.log("");

const res = spawnSync(command, commandArgs, { stdio: "inherit", env, cwd: appRoot });
const code = res.status ?? 1;

// Leave nothing behind: stop a daemon that survived and drop the temp tree.
spawnSync(daemonBinary.replace(/lajid(\.exe)?$/, (m) => m.replace("lajid", "laji")), ["daemon", "stop"], { env, stdio: "ignore" });
if (!keepDir) rmSync(tmp, { recursive: true, force: true });
else console.log(`\nkept ${tmp}`);

console.log(`\nsmoke exit code: ${code}`);
process.exit(code);
