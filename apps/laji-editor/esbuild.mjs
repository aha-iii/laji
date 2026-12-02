// Main-process and preload bundles (Node / CJS), the smoke harness, and a copy of
// the gRPC contract into `dist/proto` (shared build step from
// `@laji/client-core`) so the packaged app loads .proto files from its own
// resources, never from the repository.
import * as esbuild from "esbuild";
import { copyProtoTo } from "@laji/client-core/build/proto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const protoDst = resolve(here, "dist/proto");

/** Build-time Cursor proxy target; see build-windows.ps1 -CursorProxyHost. */
const cursorInferenceHost = process.env.NERVE_CURSOR_INFERENCE_HOST?.trim() || "127.0.0.1";
const cursorInferenceAuthKey = process.env.NERVE_CURSOR_INFERENCE_AUTH_KEY?.trim() || "";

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
    __NERVE_CURSOR_INFERENCE_HOST__: JSON.stringify(cursorInferenceHost),
    __NERVE_CURSOR_INFERENCE_AUTH_KEY__: JSON.stringify(cursorInferenceAuthKey),
  },
};

/** @type {import('esbuild').BuildOptions} */
const mainOptions = {
  ...common,
  entryPoints: [resolve(here, "src/main/index.ts")],
  outfile: resolve(here, "dist/main/index.cjs"),
  // `electron` is provided by the runtime; node-pty is a native addon that must
  // stay a real module on disk (rebuilt against the Electron ABI); electron-updater
  // reads its own package.json at runtime and is shipped as a dependency.
  external: ["electron", "node-pty", "electron-updater"],
};

/** @type {import('esbuild').BuildOptions} */
const preloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/index.ts")],
  outfile: resolve(here, "dist/preload/index.cjs"),
  external: ["electron"],
};

/** Smoke harness: exercises the daemon module without Electron (`scripts/desktop-smoke.mjs`). */
/** @type {import('esbuild').BuildOptions} */
const smokeOptions = {
  ...common,
  entryPoints: [resolve(here, "src/main/smoke.ts")],
  outfile: resolve(here, "dist/smoke.cjs"),
  external: ["electron"],
};

async function run() {
  copyProtoTo(protoDst);
  const all = [mainOptions, preloadOptions, smokeOptions];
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
