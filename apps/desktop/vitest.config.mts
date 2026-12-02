import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Same aliases as tsconfig.json / esbuild.mjs so the tests exercise the shared
// client-core modules the desktop build actually bundles.
const here = dirname(fileURLToPath(import.meta.url));
const clientCore = resolve(here, "../../packages/nerve-client-core/src");
const agentUi = resolve(here, "../../packages/laji-ui/src");

const cursorInferenceHost = process.env.NERVE_CURSOR_INFERENCE_HOST?.trim() || "127.0.0.1";
const cursorInferenceAuthKey = process.env.NERVE_CURSOR_INFERENCE_AUTH_KEY?.trim() || "";

export default defineConfig({
  define: {
    __NERVE_CURSOR_INFERENCE_HOST__: JSON.stringify(cursorInferenceHost),
    __NERVE_CURSOR_INFERENCE_AUTH_KEY__: JSON.stringify(cursorInferenceAuthKey),
  },
  resolve: {
    alias: [
      { find: /^@nerve\/client-core\/(.*)$/, replacement: `${clientCore}/$1` },
      // Same mapping the renderer build uses (`scripts/lib/client-vite-aliases.mjs`), so a test
      // exercising shared UI state imports the very module the app bundles.
      { find: /^@nerve-ext\/webview\/(.*)$/, replacement: `${agentUi}/$1` },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
