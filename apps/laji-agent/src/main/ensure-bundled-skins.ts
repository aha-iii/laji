// 装机版自带皮肤包：`resources/skins/<id>/` → `<userData>/skins/<id>/`。
//
// 背景：`skins/` 是用户目录，安装包不带的话新机器上打开设置页一个包皮肤都看不到
// （`listSkinPacks` 扫的是 userData），打包给别人用就只有内置皮肤。
//
// 落盘策略与 ensure-bundled-laji-data 的「加法式」不同：这里的包是应用资产而不是
// 用户数据，所以自带内容变了就整目录重置一次；签名没变则完全不碰（用户自己装的
// 新版 zip 或手改的 CSS 不会被启动流程冲掉）。签名记在 `skins/.bundled-skins.json`。
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { skinPacksRoot } from "./skin-packs";

const MARKER_NAME = ".bundled-skins.json";
const MARKER_VERSION = 1;

interface BundleMarker {
  version: number;
  /** 包 id → `<fileCount>:<totalBytes>`，上次落盘时的自带内容签名。 */
  packs: Record<string, string>;
}

/** `<resourcesPath>/skins`；开发态通常不存在。 */
export function bundledSkinsDir(): string | null {
  const root = process.resourcesPath;
  if (!root) return null;
  const dir = path.join(root, "skins");
  return fs.existsSync(dir) ? dir : null;
}

/** Sorted POSIX-relative paths of every file under `root`. */
function relativeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}

function signatureOf(root: string, files: readonly string[]): string {
  let bytes = 0;
  for (const rel of files) {
    try {
      bytes += fs.statSync(path.join(root, rel)).size;
    } catch {
      // Vanished mid-scan; the next run re-applies.
    }
  }
  return `${files.length}:${bytes}`;
}

function readMarker(file: string): BundleMarker {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as BundleMarker;
    if (parsed.version === MARKER_VERSION && parsed.packs && typeof parsed.packs === "object") return parsed;
  } catch {
    // No marker / corrupt: every bundled pack is (re)applied once.
  }
  return { version: MARKER_VERSION, packs: {} };
}

/**
 * 把自带的皮肤包落到用户目录，返回本次实际写出的包数。
 * 幂等：签名一致且目标清单还在就跳过，所以每次启动几乎零成本。
 */
export function ensureBundledSkins(userDataDir: string, log: Logger): number {
  const src = bundledSkinsDir();
  if (!src) return 0;
  const dest = skinPacksRoot(userDataDir);
  const markerPath = path.join(dest, MARKER_NAME);
  const marker = readMarker(markerPath);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return 0;
  }

  let copied = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    const files = relativeFiles(from);
    if (files.length === 0) continue;
    const sig = signatureOf(from, files);
    if (marker.packs[entry.name] === sig && fs.existsSync(path.join(to, "skin.json"))) continue;
    try {
      if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(to, { recursive: true });
      for (const rel of files) {
        const target = path.join(to, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(from, rel), target);
      }
      marker.packs[entry.name] = sig;
      copied += 1;
      log.info(`bundled skin pack seeded: ${entry.name} (${files.length} files)`);
    } catch (e) {
      log.warn(
        `bundled skin pack ${entry.name} skipped: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  try {
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  } catch (e) {
    log.warn(`bundled skins marker write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return copied;
}
