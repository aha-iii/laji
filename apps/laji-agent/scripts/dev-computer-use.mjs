import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export function ensureDesktopDriver(root, env, platform = process.platform) {
  if (platform !== "darwin" || env.LAJI_CU_HELPER) return;
  const dir = join(root, "crates/laji-tools/computer_use");
  const script = join(root, "scripts/build-computer-use-helper.sh");
  if (!existsSync(dir) || !existsSync(script)) return;
  const binary = join(root, "crates/laji-tools/bin/laji-cu");
  const inputs = readdirSync(dir).filter(n => /\.(swift|h|m)$/.test(n)).map(n => join(dir, n));
  const stamp = existsSync(binary) ? statSync(binary).mtimeMs : -1;
  if ([script, ...inputs].some(file => statSync(file).mtimeMs > stamp)) {
    console.log("[dev] rebuilding macOS computer_use driver");
    const tmp = binary + ".dev-" + process.pid;
    try {
      const result = spawnSync("bash", [script], {
        cwd: root, stdio: "inherit", env: { ...env, LAJI_CU_OUT: tmp },
      });
      if (result.status !== 0) {
        console.warn("[dev] computer_use build failed, keeping any previous driver");
        return;
      }
      renameSync(tmp, binary);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  env.LAJI_CU_HELPER = binary;
  console.log("[dev] computer_use driver for new engines:", binary);
}
