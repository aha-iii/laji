#!/usr/bin/env node
/**
 * 短剧工作台的壳端依赖体检。
 *
 * `src/renderer/studio` 是指向插件仓（laji-plugin/client/src/renderer/studio）的软链，
 * 插件侧每加一个桥函数 / 共享模块，壳端都得手动跟上。跟不上的后果是 Vite 解析失败：
 * 模块级 import 错误不会被 React 边界接住，整页直接白屏，日志里只有一行 SyntaxError。
 *
 * 这个脚本按 Vite 的解析方式（软链按逻辑路径解析）把 studio 下所有相对导入走一遍，
 * 报两件事：模块找不到、模块在但缺导出。退出码非 0 表示壳端确实落后于插件。
 *
 * 用法：node scripts/check-studio-deps.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const studioDir = path.join(appRoot, "src/renderer/studio");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts)$/.test(name)) out.push(p);
  }
  return out;
}

function exportsOf(file) {
  const src = readFileSync(file, "utf8");
  const out = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|type|interface|class|enum)\s+([A-Za-z0-9_$]+)/g)) {
    out.add(m[1]);
  }
  for (const m of src.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) out.add(name.trim());
    }
  }
  return out;
}

const IMPORT_RE = /import\s+(?:type\s+)?(?:[^"'`]*?from\s*)?["']([^"']+)["']/g;

const missingFiles = new Map();
const missingExports = new Map();
const exportCache = new Map();

for (const file of walk(studioDir)) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (!spec.startsWith(".")) continue;
    const base = path.resolve(path.dirname(file), spec);
    const target = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
      .map((ext) => base + ext)
      .find((p) => existsSync(p) && statSync(p).isFile());
    const from = path.relative(appRoot, file);
    if (!target) {
      if (!missingFiles.has(spec)) missingFiles.set(spec, new Set());
      missingFiles.get(spec).add(from);
      continue;
    }
    const brace = /\{([^}]*)\}/.exec(m[0]);
    if (!brace) continue;
    if (!exportCache.has(target)) exportCache.set(target, exportsOf(target));
    const available = exportCache.get(target);
    for (const raw of brace[1].split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      if (name === "" || name === "default") continue;
      if (available.has(name)) continue;
      const key = `${path.relative(appRoot, target)}#${name}`;
      if (!missingExports.has(key)) missingExports.set(key, new Set());
      missingExports.get(key).add(from);
    }
  }
}

let problems = 0;

if (missingFiles.size > 0) {
  problems += missingFiles.size;
  console.error("[studio-deps] 模块在壳端不存在：");
  for (const [spec, users] of missingFiles) console.error(`  ${spec}  ← ${[...users].join(", ")}`);
}

if (missingExports.size > 0) {
  problems += missingExports.size;
  console.error("[studio-deps] 模块在，但壳端缺这些导出：");
  for (const [key, users] of missingExports) console.error(`  ${key}  ← ${[...users].join(", ")}`);
}

if (problems === 0) {
  console.log(`[studio-deps] OK：${walk(studioDir).length} 个文件的相对导入都能在壳端解析到`);
} else {
  console.error(`[studio-deps] ${problems} 处缺口。补完再让界面加载，否则 renderer 会整页白屏。`);
  process.exitCode = 1;
}