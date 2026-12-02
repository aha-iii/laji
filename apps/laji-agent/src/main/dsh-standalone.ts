// DSH 插件的「作者独立版」通路。
//
// 有些 DSH 插件的宿主半要在加载时 import DSH 注入的包（`@deepseek-ai/dsh-llm`、
// `dsh-home-paths` …）。这些包只有 DSH 运行时才有，桥替身不出来 —— 硬装的结果是
// 进程第一行就 ERR_MODULE_NOT_FOUND。这类作者往往同时发一个自带伪宿主上下文的
// 独立版 zip（双击即用），那才是 Laji 能跑的那一半。
//
// 这里只做判定：认仓库、挑 win-x64 资产、找可执行文件。下载与解压由调用方接。

import * as fs from "node:fs";
import * as path from "node:path";

export interface GithubRepo {
  owner: string;
  repo: string;
}

export interface ReleaseAsset {
  /** 来源 release 的 tag，用于清单里的 ref。 */
  tag: string;
  name: string;
  /** 直接下载地址。 */
  url: string;
  size: number;
  /** release 页面，报错与卡片链接用。 */
  page: string;
}

const GITHUB_REPO = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/i;
/** npm/package.json 支持的缩写：`github:owner/repo`。 */
const GITHUB_SHORT = /^github:([\w.-]+)\/([\w.-]+)$/i;

/** 从包内 `package.json` 认上游仓库；README 里的链接不算。 */
export function readRepoSlug(root: string): GithubRepo | null {
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  for (const candidate of [pkg.repository, pkg.homepage, (pkg.bugs as Record<string, unknown> | undefined)?.url]) {
    const text =
      typeof candidate === "string" ? candidate : (candidate as { url?: unknown } | undefined)?.url;
    if (typeof text !== "string") continue;
    const hit = GITHUB_REPO.exec(text) ?? GITHUB_SHORT.exec(text);
    if (hit?.[1] !== undefined && hit[2] !== undefined) return { owner: hit[1], repo: hit[2] };
  }
  return null;
}

/** `win-x64` / `windows-x64` / `win64` 这类资产名；源码包不算。 */
function isWindowsBinaryAsset(name: string): boolean {
  if (!/\.zip$/i.test(name)) return false;
  if (/(?:source|src)(?:[-_.]|$)/i.test(name)) return false;
  return /(?:^|[-_.])(?:win|windows)(?:32|64)?(?:[-_.]?(?:x64|amd64|ia32|arm64))?(?:[-_.]|$)/i.test(name);
}

/**
 * 挑出可当常驻程序装的 win 资产。
 *
 * 只认非 prerelease、非 draft 的正式版；体积为空或超过上限的跳过 —— 一条 500MB
 * 的下载卡住时用户没法取消，宁可让卡片说「没找到独立版」。
 */
export function pickWindowsZipAsset(releases: unknown, maxBytes = 400 * 1024 * 1024): ReleaseAsset | null {
  if (!Array.isArray(releases)) return null;
  const rows: Record<string, unknown>[] = releases.filter(
    (raw): raw is Record<string, unknown> => raw !== null && typeof raw === "object",
  );
  // 正式版优先：预发布里的资产可能是半成品，只当正式版一个都没有时才用。
  for (const allowPrerelease of [false, true]) {
    for (const rel of rows) {
      if (rel.draft === true) continue;
      if (!allowPrerelease && rel.prerelease === true) continue;
      const tag = typeof rel.tag_name === "string" ? rel.tag_name : "";
      const page = typeof rel.html_url === "string" ? rel.html_url : "";
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      for (const rawAsset of assets) {
        if (rawAsset === null || typeof rawAsset !== "object") continue;
        const asset = rawAsset as Record<string, unknown>;
        const name = typeof asset.name === "string" ? asset.name : "";
        const url = typeof asset.browser_download_url === "string" ? asset.browser_download_url : "";
        const size = typeof asset.size === "number" ? asset.size : 0;
        if (name === "" || url === "") continue;
        if (!isWindowsBinaryAsset(name)) continue;
        if (size <= 0 || size > maxBytes) continue;
        return { tag, name, url, size, page };
      }
    }
  }
  return null;
}

const EXE_SKIP = /(?:^|[\\/])(?:unins\d*\.exe|crashpad_handler.*|payload\.exe|.*helper\.exe)$/i;

/**
 * 找独立版的主程序。
 *
 * Electron 打出来的目录里有一堆 exe（helper、crashpad、uninstall）。按名字先认
 * 插件 id，再按体积取最大那个 —— 用户双击的必然是最大的那个。
 */
export function findStandaloneExecutable(root: string, idHint: string): string | null {
  const found: { rel: string; size: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // resources/ 是插件的资源目录，里面不会有主程序。
        if (depth === 0 && /^(?:resources|locales|node_modules|\.git)$/i.test(entry.name)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!/\.exe$/i.test(entry.name)) continue;
      const rel = path.relative(root, full);
      if (EXE_SKIP.test(rel) || EXE_SKIP.test(`/${entry.name}`)) continue;
      try {
        found.push({ rel, size: fs.statSync(full).size });
      } catch {
        /* 读不到就当没有 */
      }
    }
  };
  walk(root, 0);
  if (found.length === 0) return null;

  const slug = idHint.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const named = found.find((exe) => {
    const base = path.basename(exe.rel, path.extname(exe.rel)).toLowerCase().replace(/[^a-z0-9]+/g, "");
    return base !== "" && slug.includes(base);
  });
  if (named !== undefined) return named.rel;
  found.sort((a, b) => b.size - a.size);
  return found[0]!.rel;
}

/** 目录里有没有可直接启动的独立版（下载后先判一次，别白解压）。 */
export function looksStandaloneDir(root: string): boolean {
  try {
    return fs.readdirSync(root).some((name) => /\.exe$/i.test(name));
  } catch {
    return false;
  }
}
