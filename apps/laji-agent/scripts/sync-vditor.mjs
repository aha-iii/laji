// Vditor 的 lute 解析器、图标、i18n 都是运行时按 `${cdn}/dist/...` 用 <script> 加载的，
// 桌面端没有外网，所以把这些资源同步进渲染层的 public/，由 Vditor 的 cdn 选项指向本地路径。
import { cp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// 计划面板只用到 markdown 即时渲染：不含 mermaid/katex/echarts 等可选渲染器。
// highlight.js 是代码块必需的（默认 github 主题）。
const ENTRIES = ["js/lute", "js/i18n", "js/icons", "js/highlight.js", "css/content-theme"];

const pkgPath = require.resolve("vditor/package.json");
const distDir = resolve(dirname(pkgPath), "dist");
const target = resolve(here, "../src/renderer/public/vditor/dist");

await rm(target, { recursive: true, force: true });
for (const entry of ENTRIES) {
  await mkdir(dirname(resolve(target, entry)), { recursive: true });
  await cp(resolve(distDir, entry), resolve(target, entry), { recursive: true });
}
console.log(`[sync-vditor] ${ENTRIES.length} entries → ${target}`);
