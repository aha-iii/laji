import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import {
  agentUi,
  clientCore,
  markdownRenderRoot,
  nerveClientAliases,
  nerveRoot,
  resolveNerveRoot,
  vsTree,
  workbench,
} from "../../scripts/lib/client-vite-aliases.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// studio 目录软链到插件仓真源，dev 直接复用 plugin/client 这套代码。
const pluginRoot = resolve(here, "../../../laji-plugin");
const pluginStudio = resolve(pluginRoot, "client/src/renderer/studio");

function norm(p: string): string {
  return p.replace(/\\/g, "/");
}

function viteUsePollingWatch(): boolean {
  if (process.env.VITE_USE_POLLING === "0") return false;
  if (process.env.VITE_USE_POLLING === "1") return true;
  if (process.env.CHOKIDAR_USEPOLLING === "1" || process.env.CHOKIDAR_USEPOLLING === "true") return true;
  return norm(here).startsWith("/mnt/");
}

const uiPackageRoot = markdownRenderRoot ?? resolve(resolveNerveRoot(), "packages/laji-markdown-render");
const watchRoots = [resolve(here, "src"), agentUi, workbench, clientCore, vsTree, uiPackageRoot, pluginStudio].map(norm);
const usePolling = viteUsePollingWatch();

export default defineConfig({
  root: resolve(here, "src/renderer"),
  base: "./",
  plugins: [react()],
  resolve: {
    // studio 为软链：保留逻辑路径，让 ../bridge、../components、../../shared 等仍解析回本壳适配层。
    preserveSymlinks: true,
    alias: nerveClientAliases(),
    dedupe: ["react", "react-dom", "marked", "dompurify", "highlight.js"],
  },
  optimizeDeps: {
    // Workspace sources via alias; prebundling caches stale markdown/mermaid UI.
    exclude: ["@laji/markdown-render", "@laji/markdown-contract"],
  },
  server: {
    host: process.platform === "win32" ? "127.0.0.1" : true,
    port: 5174,
    strictPort: true,
    fs: {
      allow: [resolve(here, ".."), nerveRoot, pluginRoot, resolve(here, "../../node_modules"), resolve(here, "node_modules")],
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
      input: {
        main: resolve(here, "src/renderer/index.html"),
        editor: resolve(here, "src/renderer/editor.html"),
        // 造梦AI 独立客户端窗（src/main/zaomeng-window.ts）：独立 BrowserWindow 加载。
        zaomeng: resolve(here, "src/renderer/zaomeng.html"),
        // 桌面宠物层：独立透明窗（src/main/pet-window.ts）加载的第二个页面。
        pet: resolve(here, "src/renderer/pet.html"),
        // 右下角审批通知窗（src/main/approval-toast-window.ts）：主窗不在前台时的可决策小卡。
        approvalToast: resolve(here, "src/renderer/approval-toast.html"),
      },
      output: {
        // Keep language loaders out of the large editor chunk. Vite re-parses
        // chunks containing dynamic preload markers in its WASM import lexer.
        manualChunks(id: string) {
          const file = norm(id);
          if (!file.includes("/monaco-editor/esm/vs/")) return;
          if (/\/vs\/languages?\//.test(file)) return;
          return "monaco";
        },
      },
    },
  },
  worker: { format: "es" },
});
