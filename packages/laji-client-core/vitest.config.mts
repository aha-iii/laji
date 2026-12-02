import { defineConfig } from "vitest/config";

// The package is pure Node/TS (no DOM, no editor API), so a plain node
// environment covers every module under test.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    reporters: ["default"],
  },
});
