// Main-process and preload bundles (Node / CJS), the smoke harness, and a copy of
// the gRPC contract into `dist/proto` (shared build step from
// `@laji/client-core`) so the packaged app loads .proto files from its own
// resources, never from the repository.
import * as esbuild from "esbuild";
import { copyProtoTo } from "@laji/client-core/build/proto";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const protoDst = resolve(here, "dist/proto");

/** Shared client core, bundled from source (the package publishes TypeScript). */
const clientCore = resolve(here, "../../packages/laji-client-core/src");
const bridgeClient = resolve(here, "../../packages/laji-bridge-client/src");
const alias = {
  "@laji/client-core/daemon": resolve(clientCore, "daemon"),
  "@laji/client-core/shared": resolve(clientCore, "shared"),
  "@laji/bridge-client": resolve(bridgeClient, "index.ts"),
  "@laji/bridge-client/schemes": resolve(bridgeClient, "schemes.ts"),
  "@laji/bridge-client/agent": resolve(bridgeClient, "agent-link.ts"),
  "@laji/bridge-client/editor": resolve(bridgeClient, "editor-link.ts"),
  "@laji/bridge-client/electron-app-path": resolve(bridgeClient, "electron-app-path.ts"),
};

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: !production,
  minify: false,
  logLevel: "info",
  alias,
  define: {
    "process.env.NODE_ENV": production ? '"production"' : '"development"',
  },
};

/** @type {import('esbuild').BuildOptions} */
const mainOptions = {
  ...common,
  entryPoints: [resolve(here, "src/main/index.ts")],
  outfile: resolve(here, "dist/main/index.cjs"),
  // `electron` is provided by the runtime; node-pty / koffi are native addons that must
  // stay real modules on disk (koffi loads platform `.node` + `laji_host` cdylib at runtime);
  // electron-updater reads its own package.json at runtime and is shipped as a dependency.
  external: ["electron", "node-pty", "koffi", "electron-updater"],
};

/** @type {import('esbuild').BuildOptions} */
const preloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/index.ts")],
  outfile: resolve(here, "dist/preload/index.cjs"),
  external: ["electron"],
};

/** Splash window preload (retry / logs / quit). */
/** @type {import('esbuild').BuildOptions} */
const splashPreloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/splash.ts")],
  outfile: resolve(here, "dist/preload/splash.cjs"),
  external: ["electron"],
};

/** Startup intro preload (full-screen video splash bridge). */
/** @type {import('esbuild').BuildOptions} */
const introPreloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/intro.ts")],
  outfile: resolve(here, "dist/preload/intro.cjs"),
  external: ["electron"],
};

/** Screenshot overlay preload. */
/** @type {import('esbuild').BuildOptions} */
const snipPreloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/snip.ts")],
  outfile: resolve(here, "dist/preload/snip.cjs"),
  external: ["electron"],
};

/** 桌面宠物层 preload（命中检测 → 主进程穿透开关）。 */
/** @type {import('esbuild').BuildOptions} */
const petPreloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/pet.ts")],
  outfile: resolve(here, "dist/preload/pet.cjs"),
  external: ["electron"],
};

/** 右下角审批通知窗 preload（三条决策 + 高度回报）。 */
/** @type {import('esbuild').BuildOptions} */
const approvalToastPreloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/approval-toast.ts")],
  outfile: resolve(here, "dist/preload/approval-toast.cjs"),
  external: ["electron"],
};

/** Smoke harness: exercises the daemon module without Electron (`scripts/desktop-smoke.mjs`). */
/** @type {import('esbuild').BuildOptions} */
const smokeOptions = {
  ...common,
  entryPoints: [resolve(here, "src/main/smoke.ts")],
  outfile: resolve(here, "dist/smoke.cjs"),
  external: ["electron", "koffi"],
};

function copyStaticDir(name) {
  const src = resolve(here, "static", name);
  const dst = resolve(here, "dist", name);
  if (!existsSync(src)) {
    throw new Error(`missing ${name} assets: ${src}`);
  }
  mkdirSync(dst, { recursive: true });
  cpSync(src, dst, { recursive: true });
}

async function run() {
  copyProtoTo(protoDst);
  copyStaticDir("splash");
  // Both startup dialogs use the same source as scripts/gen-icon.mjs.
  cpSync(resolve(here, "assets/agent-corex-logo.svg"), resolve(here, "dist/splash/agent-corex-logo.svg"));
  copyStaticDir("snip");
  // dsh 桥：一个要交给外部 Node 进程执行的脚本，不能被打进 main bundle。
  copyStaticDir("bridge");
  const all = [
    mainOptions,
    preloadOptions,
    splashPreloadOptions,
    introPreloadOptions,
    snipPreloadOptions,
    petPreloadOptions,
    approvalToastPreloadOptions,
    smokeOptions,
  ];
  if (watch) {
    const contexts = await Promise.all(all.map((o) => esbuild.context(o)));
    await Promise.all(contexts.map((c) => c.watch()));
    console.log("[esbuild] watching main + preload + smoke");
    return;
  }
  await Promise.all(all.map((o) => esbuild.build(o)));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
