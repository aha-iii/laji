// Rebuilds native addons (node-pty) against the Electron ABI. Reports the
// missing toolchain explicitly instead of leaving a half-built addon behind:
// the terminal then stays disabled with the same hint at runtime.
import { rebuild } from "@electron/rebuild";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const projectRootPath = resolve(here, "..");

const electronVersion = require("electron/package.json").version;
// `--both` in scripts/pack/pack-mac.sh builds one dmg per arch; the addon has to match the
// arch of the packaged app, not the arch of this host.
const targetArch = process.env.LAJI_NATIVE_ARCH;
if (targetArch && !["x64", "arm64"].includes(targetArch)) {
  console.error(`LAJI_NATIVE_ARCH must be x64 or arm64, got ${targetArch}`);
  process.exit(1);
}

const HINTS = {
  linux: "sudo apt install -y python3 make g++   (or the distribution equivalent)",
  win32: "install the Visual Studio Build Tools with the C++ workload and Python 3",
  darwin: "xcode-select --install",
};

try {
  await rebuild({
    buildPath: projectRootPath,
    electronVersion,
    onlyModules: ["node-pty"],
    force: true,
    arch: targetArch,
  });
  console.log(`node-pty rebuilt for electron ${electronVersion}${targetArch ? ` (${targetArch})` : ""}`);
} catch (err) {
  const hint = HINTS[process.platform] ?? "install a C++ toolchain and python3";
  console.error(`node-pty rebuild failed: ${err instanceof Error ? err.message : String(err)}`);
  console.error(`the integrated terminal will stay disabled until this succeeds. Required toolchain: ${hint}`);
  process.exit(1);
}
