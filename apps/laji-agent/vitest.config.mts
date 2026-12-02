import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Same aliases as tsconfig.json / esbuild.mjs so the tests exercise the shared
// client-core modules the desktop build actually bundles.
const here = dirname(fileURLToPath(import.meta.url));
const clientCore = resolve(here, "../../packages/laji-client-core/src");

export default defineConfig({
  resolve: {
    alias: [{ find: /^@laji\/client-core\/(.*)$/, replacement: `${clientCore}/$1` }],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The git suites drive a real `git` binary (dozens of spawns per test on
    // Windows), which blows past the 5s default under any load.
    testTimeout: 30_000,
  },
});
