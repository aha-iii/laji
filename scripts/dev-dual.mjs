// Start laji-agent + laji-editor dev servers from the dev mirror (or repo root).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const concurrentlyJs = resolve(root, "node_modules/concurrently/dist/bin/index.js");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

const opts = { cwd: root, stdio: "inherit", shell: process.platform === "win32" };

if (existsSync(concurrentlyJs)) {
  spawn(
    process.execPath,
    [concurrentlyJs, "-k", "-n", "agent,editor", "-c", "cyan,magenta", "npm run dev -w laji-agent", "npm run dev -w laji-editor"],
    opts,
  );
} else {
  const agent = spawn(npmCmd, ["run", "dev", "-w", "laji-agent"], opts);
  const editor = spawn(npmCmd, ["run", "dev", "-w", "laji-editor"], opts);
  agent.on("exit", (code) => process.exit(code ?? 0));
  editor.on("exit", (code) => process.exit(code ?? 0));
}
