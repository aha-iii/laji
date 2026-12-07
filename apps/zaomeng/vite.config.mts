import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import { agentUi, clientCore, nerveClientAliases, nerveRoot } from "../../scripts/lib/client-vite-aliases.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// studio 目录软链到插件仓真源，dev 直接复用 plugin/client 这套代码。
const pluginRoot = resolve(here, "../../../laji-plugin");
const pluginStudio = resolve(pluginRoot, "client/src/renderer/studio");

function norm(p: string): string {
  return p.replace(/\\/g, "/");
}

const watchRoots = [resolve(here, "src"), agentUi, clientCore, pluginStudio].map(norm);

export default defineConfig({
  root: resolve(here, "src/renderer"),
  base: "./",
  plugins: [react()],
  resolve: {
    // studio 为软链：保留逻辑路径，让 ../bridge、../components、../../shared 等仍解析回本壳适配层。
    preserveSymlinks: true,
    alias: nerveClientAliases(),
    dedupe: ["react", "react-dom"],
  },
  server: {
    host: process.platform === "win32" ? "127.0.0.1" : true,
    port: 5176,
    strictPort: true,
    fs: {
      allow: [resolve(here, ".."), nerveRoot, pluginRoot, resolve(here, "../../node_modules"), resolve(here, "node_modules")],
    },
    watch: {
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
  },
});
