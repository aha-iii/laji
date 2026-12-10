#!/usr/bin/env node
/**
 * 本包的类型门禁。
 *
 * 为什么不是裸 `tsc`：扩展的 program 通过 `paths` 直接把
 * `packages/laji-client-core`、`packages/laji-ui`、`apps/laji-agent` 的**源码**
 * 编进来（与 esbuild 的 alias 一致）。这些上游包在当前 commit 上自身并不
 * 类型干净（`npm run typecheck -w packages/laji-client-core` 就会失败），
 * 所以裸 tsc 的退出码反映的不是本包的状况。
 *
 * 这个脚本的契约：
 *   - 只把 `src/`、`webview/src/`（加 --with-tests 时的 `test/`）里的错误当失败；
 *   - 包外错误按目录汇总打印，作为可见的技术债，不阻断。
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const withTests = process.argv.includes("--with-tests");

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const projects = withTests
  ? [resolve(pkgRoot, "tsconfig.test.json")]
  : [resolve(pkgRoot, "tsconfig.json"), resolve(pkgRoot, "webview/tsconfig.json")];

const inScopePrefixes = withTests ? ["src/", "test/"] : ["src/", "webview/src/"];
const errorLine = /^(.+?)\((\d+),(\d+)\): error (TS\d+):/;

let failed = false;
for (const project of projects) {
  const rel = project.slice(pkgRoot.length + 1).replaceAll("\\", "/");
  const run = spawnSync(process.execPath, [tsc, "--noEmit", "-p", project], {
    cwd: pkgRoot,
    encoding: "utf8",
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const inScope = [];
  const outside = new Map();
  for (const line of output.split(/\r?\n/)) {
    const m = errorLine.exec(line);
    if (!m) continue;
    const file = m[1];
    const isScoped = inScopePrefixes.some((p) => file.split("\\").join("/").startsWith(p));
    if (isScoped) {
      inScope.push(line);
      continue;
    }
    const bucket = file.includes("packages/")
      ? file.slice(file.indexOf("packages/")).split("/").slice(0, 2).join("/")
      : file.includes("laji-agent/")
        ? "apps/laji-agent"
        : "其他";
    outside.set(bucket, (outside.get(bucket) ?? 0) + 1);
  }

  if (inScope.length > 0) {
    failed = true;
    console.error(`\n[${rel}] 本包错误 ${inScope.length} 条：`);
    for (const line of inScope) console.error("  " + line);
  } else {
    console.log(`[${rel}] 本包错误 0 条`);
  }
  const outsideTotal = [...outside.values()].reduce((a, b) => a + b, 0);
  if (outsideTotal > 0) {
    const detail = [...outside.entries()].map(([k, v]) => `${k}=${v}`).join(", ");
    console.log(`[${rel}] 包外错误 ${outsideTotal} 条（上游技术债，不阻断）：${detail}`);
  }
}

if (failed) process.exit(1);
console.log("\ntypecheck 通过（本包范围内 0 错误）");
