import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const markdownContract = resolve(repoRoot, "packages/laji-markdown-contract/src");
const markdownRender = resolve(repoRoot, "packages/laji-markdown-render/src");

// The transport and view-model modules moved to `@nerve/client-core` and are
// tested there; what is left here covers the `src/shared/*` re-export surface the
// webview imports. Plain node environment: nothing under test touches the DOM.
export default defineConfig({
  resolve: {
    alias: {
      "@laji/markdown-contract": markdownContract,
      "@laji/markdown-render": markdownRender,
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    reporters: ["default"],
  },
});
