// Main-process and preload bundles (Node / CJS). Shared client core is bundled
// from source via the alias map; `electron` is provided by the runtime.

import * as esbuild from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const clientCore = resolve(here, "../../packages/laji-client-core/src");

const alias = {
  "@laji/client-core/daemon": resolve(clientCore, "daemon"),
  "@laji/client-core/shared": resolve(clientCore, "shared"),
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
  external: ["electron"],
};

/** @type {import('esbuild').BuildOptions} */
const preloadOptions = {
  ...common,
  entryPoints: [resolve(here, "src/preload/index.ts")],
  outfile: resolve(here, "dist/preload/index.cjs"),
  external: ["electron"],
};

async function run() {
  const all = [mainOptions, preloadOptions];
  if (watch) {
    const contexts = await Promise.all(all.map((o) => esbuild.context(o)));
    await Promise.all(contexts.map((c) => c.watch()));
    console.log("[esbuild] watching main + preload");
    return;
  }
  await Promise.all(all.map((o) => esbuild.build(o)));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
