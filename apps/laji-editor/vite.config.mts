import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import { agentUi, clientCore, nerveClientAliases, nerveRoot, workbench } from "../../scripts/lib/client-vite-aliases.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function norm(p: string): string {
  return p.replace(/\\/g, "/");
}

function viteUsePollingWatch(): boolean {
  if (process.env.VITE_USE_POLLING === "0") return false;
  if (process.env.VITE_USE_POLLING === "1") return true;
  if (process.env.CHOKIDAR_USEPOLLING === "1" || process.env.CHOKIDAR_USEPOLLING === "true") return true;
  return norm(here).startsWith("/mnt/");
}

const watchRoots = [resolve(here, "src"), agentUi, workbench, clientCore].map(norm);
const usePolling = viteUsePollingWatch();

export default defineConfig({
  root: resolve(here, "src/renderer"),
  base: "./",
  plugins: [react()],
  resolve: {
    alias: nerveClientAliases(),
    dedupe: ["react", "react-dom", "marked", "dompurify", "highlight.js"],
  },
  server: {
    host: process.platform === "win32" ? "127.0.0.1" : true,
    port: 5175,
    strictPort: true,
    fs: {
      allow: [resolve(here, ".."), nerveRoot, resolve(here, "../../node_modules"), resolve(here, "node_modules")],
    },
    watch: usePolling
      ? { usePolling: true, interval: 1000, ignored: ["**/node_modules/**", "**/dist/**", "**/target/**"] }
      : {
          ignored: (path: string) => {
            const p = norm(path);
            if (p.includes("/node_modules/") || p.includes("/dist/") || p.includes("/target/")) return true;
            return !watchRoots.some((root) => p === root || p.startsWith(`${root}/`));
          },
        },
  },
  build: {
    outDir: resolve(here, "dist/renderer"),
    emptyOutDir: true,
    sourcemap: false,
    target: "chrome130",
    chunkSizeWarningLimit: 4_000,
    rollupOptions: {
      output: {
        manualChunks: (id: string) => (id.includes("monaco-editor") ? "monaco" : undefined),
      },
    },
  },
  worker: { format: "es" },
});
