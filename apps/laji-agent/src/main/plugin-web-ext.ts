// DSH 的**客户端插件** → Laji 的 Web 扩展包。
//
// 外部市场里有一大类是「往界面里加东西」：余额挂件、桌面宠物、背景图、UI 拾取器。
// 它们和技能包、主题都不一样，但拆开看是同一套东西：
//
//   ① package.json 的 `dsh.client`（platform: "web"）声明自己是浏览器侧插件；
//   ② 一个跑在渲染层的脚本 —— 两种形态：
//      · `window.__ModuleLoader__.load({ id, factory(require) })`（DSH 官方形态，
//        factory 里 `require('react')` 拿共享 React，然后自己往 DOM/slot 里挂）
//      · 自执行的 IIFE，直接 `document.body.appendChild(...)`（鲸鱼挂件就是这种）
//   ③ 一堆静态资源（png/gif/mp3），脚本按包内相对路径或绝对路由去取。
//
// ②③ 在 Laji 里都能跑：`laji-plugin://<id>/<path>` 协议本来就把插件目录供给渲染层，
// CSP 也允许 `script-src laji-plugin:`。缺的只有 ① 背后的宿主服务（DSH 的 REST /
// slot 系统），那部分由渲染层的 loader shim 兜底（见 renderer/web-extensions.ts）。
//
// 所以这里只做一件事：把包**原样**摆成 Laji 能装的形状，并写清入口在哪。

import * as fs from "node:fs";
import * as path from "node:path";

import { renderManifest } from "./plugin-remote";
import { findHostEntryRel, readDshMeta, scanHostModules, scanHostServices, summarizeCordisPatch } from "./dsh-adapt";
import { countRoutes } from "./dsh-bridge";
import type { PackMeta } from "./plugin-remote";

export interface WebExtensionManifest {
  id: string;
  name: string;
  version: string;
  /** Pack-relative path of the browser-side entry script. */
  entry: string;
  /**
   * `moduleLoader` — the script registers itself via `window.__ModuleLoader__.load`;
   * `classic` — a self-executing script that touches the DOM on load.
   */
  loader: "moduleLoader" | "classic";
  /** Pack-relative directory the script resolves its assets from. */
  assetsDir: string;
}

/** Files a converted pack never needs. */
const DROP = new Set([".git", ".github", "node_modules", "test", "tests", "__tests__", ".vscode"]);

/** A UI plugin is not a media library: past this we only keep the entry + assets. */
const MAX_PACK_BYTES = 60 * 1024 * 1024;

/** Where a client entry can hide. Order matters: the declared one wins. */
const ENTRY_CANDIDATES = [
  "client.js",
  "lib/client.js",
  "client/index.js",
  "src/client.js",
  "assets/client.js",
];

const MODULE_LOADER = "__ModuleLoader__";

interface PackageJson {
  main?: unknown;
  exports?: unknown;
  dsh?: unknown;
}

function readPackageJson(root: string): PackageJson | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as PackageJson) : null;
  } catch {
    return null;
  }
}

/**
 * The browser-side entry, or null when this package has no runnable client code.
 *
 * `lib/index.js` (the Node-side plugin) is explicitly excluded: it imports
 * `node:fs` and registers cordis services, so running it in the renderer would
 * either throw on the first import or do nothing at all.
 */
export function findClientEntry(root: string): { entry: string; loader: WebExtensionManifest["loader"] } | null {
  const pkg = readPackageJson(root);
  const mainFile = pkg !== null && typeof pkg.main === "string" ? normalise(pkg.main) : null;

  const candidates: string[] = [];
  // DSH declares its client half as `dsh.client` — a string in old packages, an
  // object (`{ platform, inject, entry }`) in current ones. Neither is `exports[\"./client\"]`,
  // so both spellings have to be read here or the entry is only found by guesswork.
  const dshClient = (pkg?.dsh as Record<string, unknown> | undefined)?.client;
  const declaredDsh: string[] = [];
  if (typeof dshClient === "string") declaredDsh.push(dshClient);
  else if (dshClient !== null && typeof dshClient === "object") {
    for (const key of ["entry", "main", "default", "import", "browser"]) {
      const value = (dshClient as Record<string, unknown>)[key];
      if (typeof value === "string") declaredDsh.push(value);
    }
  }
  for (const target of declaredDsh) {
    const rel = normalise(target);
    if (fs.existsSync(path.join(root, rel))) candidates.push(rel);
  }
  const declared = ENTRY_CANDIDATES.filter((p) => fs.existsSync(path.join(root, p)));
  candidates.push(...declared);

  // `exports["./client"]` is the other way packages point at a client build; it is
  // an object with `default` / `import` / `require` in ESM-first packages.
  const exportsField = pkg?.exports;
  if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    const client = (exportsField as Record<string, unknown>)["./client"];
    const targets: string[] = [];
    if (typeof client === "string") targets.push(client);
    else if (client !== null && typeof client === "object") {
      for (const key of ["default", "import", "require", "browser"]) {
        const value = (client as Record<string, unknown>)[key];
        if (typeof value === "string") targets.push(value);
      }
    }
    for (const target of targets) {
      const rel = normalise(target);
      if (fs.existsSync(path.join(root, rel))) candidates.unshift(rel);
    }
  }

  for (const rel of candidates) {
    if (mainFile !== null && rel === mainFile) continue;
    const verdict = classifyFile(path.join(root, rel));
    if (verdict !== null) return { entry: rel, loader: verdict };
  }

  // Last resort: any script beside the assets that clearly drives the DOM
  // (鲸鱼挂件 ships `assets/whale-widget.js` and no `client` field at all).
  for (const dir of ["assets", "public", "static", "."]) {
    const abs = path.join(root, dir);
    let names: string[];
    try {
      names = fs.readdirSync(abs);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!/\.(js|mjs)$/.test(name)) continue;
      const rel = normalise(path.join(dir, name));
      if (mainFile !== null && rel === mainFile) continue;
      if (rel.startsWith("lib/")) continue;
      const verdict = classifyFile(path.join(root, rel));
      if (verdict !== null) return { entry: rel, loader: verdict };
    }
  }
  return null;
}

/** Which loader drives this script — or null when it is not browser code. */
function classify(head: string): WebExtensionManifest["loader"] | null {
  if (head === "") return null;
  if (head.includes(MODULE_LOADER)) return "moduleLoader";
  // Node-only modules announce themselves with these; a browser bundle can still
  // contain the word inside a string, but it will not *start* with an import.
  if (/^\s*import\s|^\s*export\s|require\(\s*["']node:/.test(head)) return null;
  if (/\bdocument\.(createElement|body|head|querySelector|addEventListener)\b/.test(head)) return "classic";
  return null;
}

/**
 * 整个文件的判定。`head` 只有 8KB，而 DSH 客户端 bundle 会把契约写在**末尾**：
 * dsh-pet 的 `lib/client.js` 有 682KB，`window.__ModuleLoader__.load({ id, factory })`
 * 出现在 offset 682152。只看头部会把这类插件判成「不是浏览器代码」，于是它明明
 * 带着宿主契约却装不上。所以头部判不出来时再读全文——只对候选文件读，且只读一次。
 */
function classifyFile(file: string): WebExtensionManifest["loader"] | null {
  const verdict = classify(readHead(file));
  if (verdict !== null) return verdict;
  let full: string;
  try {
    full = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  return classify(full);
}

function readHead(file: string): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(4096);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function normalise(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function dirSize(dir: string): number {
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    total += stat.isDirectory() ? dirSize(full) : stat.size;
  }
  return total;
}

function copyAll(from: string, to: string, skip: (rel: string) => boolean, rel = ""): void {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (DROP.has(name)) continue;
    const childRel = rel === "" ? name : `${rel}/${name}`;
    if (skip(childRel)) continue;
    const src = path.join(from, name);
    const dest = path.join(to, name);
    const stat = fs.statSync(src);
    if (stat.isDirectory()) copyAll(src, dest, skip, childRel);
    else fs.copyFileSync(src, dest);
  }
}

/**
 * Turn an unpacked UI-plugin package into a Laji pack, or null when the package
 * carries no browser code (tool / memory / LLM wrappers all land here).
 *
 * The whole package is copied, not just the entry: these scripts load sibling
 * assets by relative path (`./DSniang1.png`) and by package-relative path, so
 * anything dropped here becomes a broken image at runtime.
 */
export function buildWebExtensionPack(
  root: string,
  meta: PackMeta,
  outDir: string,
): { dir: string; extension: WebExtensionManifest; appId: string | null } | null {
  const found = findClientEntry(root);
  if (found === null) return null;

  const oversized = dirSize(root) > MAX_PACK_BYTES;
  // 宿主半：上游 package.json 的 dsh 字段 + 入口源码里的路由注册。
  // 界面插件没有它就是一个永远黑着的面板，所以入口不能当缓存掋掉。
  const dshMeta = readDshMeta(root);
  const hostEntry = findHostEntryRel(root);
  const hostRoutes = countRoutes(root);
  const patch = summarizeCordisPatch(root, dshMeta.bundlePatch);
  const scan = hostEntry === null ? { used: [], missing: [] } : scanHostServices(root, hostEntry);
  const keep = new Set([found.entry, "package.json", "laji.plugin.toml", "web"]);
  if (hostEntry !== null) keep.add(hostEntry);
  const entryDir = path.posix.dirname(found.entry);
  copyAll(root, outDir, (rel) => {
    if (!oversized) return false;
    // Too big to ship whole: keep the entry, whatever sits beside it, and assets.
    return !(keep.has(rel) || rel.startsWith(`${entryDir}/`) || rel.startsWith("assets/") || rel.startsWith("dist/"));
  });

  const extension: WebExtensionManifest = {
    id: meta.id,
    name: meta.name,
    version: meta.version || "0.0.0",
    entry: found.entry,
    loader: found.loader,
    assetsDir: entryDir === "." ? "" : entryDir,
  };
  fs.mkdirSync(path.join(outDir, "web"), { recursive: true });
  fs.writeFileSync(path.join(outDir, "web", "web-ext.json"), `${JSON.stringify(extension, null, 2)}\n`, {
    mode: 0o644,
  });
  // patch 里能转的标量落成包内默认值文件，桥在 settings.register 时当 base 读。
  if (Object.keys(patch.settings).length > 0) {
    fs.writeFileSync(path.join(outDir, "dsh-settings.json"), `${JSON.stringify(patch.settings, null, 2)}\n`, {
      mode: 0o644,
    });
  }
  // 宿主半的 app id 要与清单里的一致（卡片、supervisor 都按它认）。
  const appId = hostRoutes > 0 ? `${meta.id}-host`.replace(/[^\w.@-]+/g, "-") : null;
  // 桥没做替身的上游模块：进程会在第一行 import 就退出，比服务缺口更致命，
  // 也更容易被漏报（它不经过 `ctx.xxx`）。
  const moduleGaps = scanHostModules(root, findHostEntryRel(root)).missing;
  fs.writeFileSync(
    path.join(outDir, "laji.plugin.toml"),
    renderManifest(meta, {
      origin: { source: "dsh" },
      ...(hostRoutes > 0 || moduleGaps.length > 0
        ? { host: { routes: hostRoutes, degraded: [...scan.missing, ...moduleGaps] } }
        : {}),
      ...(dshMeta.bundlePatch !== null || patch.unsupported.length > 0 ? { patch } : {}),
    }),
    { mode: 0o644 },
  );
  return { dir: outDir, extension, appId };
}

/** Read back the manifest written by `buildWebExtensionPack`. */
export function readWebExtension(packDir: string): WebExtensionManifest | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(packDir, "web", "web-ext.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.entry !== "string") return null;
    if (rec.loader !== "moduleLoader" && rec.loader !== "classic") return null;
    return {
      id: rec.id,
      name: typeof rec.name === "string" ? rec.name : rec.id,
      version: typeof rec.version === "string" ? rec.version : "0.0.0",
      entry: rec.entry,
      loader: rec.loader,
      assetsDir: typeof rec.assetsDir === "string" ? rec.assetsDir : "",
    };
  } catch {
    return null;
  }
}
