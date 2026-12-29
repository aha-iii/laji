import { defineConfig } from "vitest/config";
import { nerveClientAliases } from "../../scripts/lib/client-vite-aliases.mjs";

export default defineConfig({
  resolve: { alias: nerveClientAliases() },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The git suites drive a real `git` binary (dozens of spawns per test on
    // Windows), which blows past the 5s default under any load.
    testTimeout: 30_000,
  },
});
