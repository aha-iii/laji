#!/usr/bin/env node
/**
 * Cross-platform npm entry for vscode:* scripts.
 * WSL/Linux -> bash *.sh ; Windows -> powershell *.ps1
 */
const { spawnSync } = require("child_process");
const path = require("path");
const os = require("os");

const action = process.argv[2];
const extraArgs = process.argv.slice(3);
const scriptDir = __dirname;
const repoRoot = path.join(scriptDir, "..", "..");
const isWin = os.platform() === "win32";

const winScripts = {
  setup: "setup-fork-windows.ps1",
  build: "build-windows.ps1",
  dist: "dist-windows.ps1",
  dev: "dev-windows.ps1",
  native: "rebuild-native-windows.ps1",
  vc: "install-vc-tools-windows.ps1",
};

const unixScripts = {
  setup: "setup-fork.sh",
  build: "build.sh",
  dev: "dev.sh",
  deps: "install-linux-deps.sh",
};

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!action) {
  fail("usage: node scripts/vscode/npm-run.js <setup|build|dist|dev|native|vc|deps> [args...]");
}

if (isWin) {
  const ps1 = winScripts[action];
  if (!ps1) {
    if (action === "deps") {
      fail("vscode:deps is for WSL/Linux only; run in WSL: bash scripts/vscode/install-linux-deps.sh");
    }
    fail(`vscode:${action} has no Windows script`);
  }
  const ps1Path = path.join(scriptDir, ps1);
  const ps = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const result = spawnSync(
    ps,
    ["-ExecutionPolicy", "Bypass", "-File", ps1Path, ...extraArgs],
    { stdio: "inherit", cwd: repoRoot, shell: false },
  );
  process.exit(result.status ?? 1);
}

const sh = unixScripts[action];
if (!sh) {
  if (action === "native" || action === "vc") {
    fail(`vscode:${action} is Windows-only; use WSL bash scripts/vscode/dev.sh after setup/build in WSL`);
  }
  fail(`vscode:${action} has no Unix script`);
}

const shPath = path.join(scriptDir, sh);
const result = spawnSync("bash", [shPath, ...extraArgs], { stdio: "inherit", cwd: repoRoot });
process.exit(result.status ?? 1);
