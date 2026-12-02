import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveNodeBinary } from "./node-bin.mjs";
import { patchLajiPrompt } from "./patch-laji-prompt.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveUpstreamEntry() {
  const pkgRoot = path.dirname(require.resolve("cursor-openai-api/package.json"));
  return path.join(pkgRoot, "src", "index.ts");
}

function resolveTsxCli() {
  return path.join(path.dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");
}

const entry = resolveUpstreamEntry();
const tsxCli = resolveTsxCli();
patchLajiPrompt();
const cwd = process.env.CURSOR_CWD?.trim() || process.cwd();
const { bin, env } = resolveNodeBinary(process.env);

const child = spawn(bin, [tsxCli, entry], {
  stdio: "inherit",
  env,
  cwd,
  windowsHide: true,
});

child.on("error", (err) => {
  console.error("[cursor-inference-proxy] failed to spawn upstream:", err.message);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`[cursor-inference-proxy] upstream exited on signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
