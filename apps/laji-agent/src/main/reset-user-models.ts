// 2.0.2 一次性迁移：清掉安装用户的所有本地模型配置。
//
// 产品行为：模型选择器只保留 `auto`，它内部的 OpenCode profile 由
// `builtin-auto-models` 渲染进 config.toml，不再进 `settings.models`。
//
// 清理两处：
//   1. `settings.json` 的 models / presets / provider / modelId / baseUrl /
//      disabledDaemonProfiles（调用方负责落盘，这里只判定时机）；
//   2. `config.toml` 里所有 `[[model.profiles]]` 与 `[model.routing*]`，因为旧版把
//      `api_key` 明文写在这些 profile 里，仅清 settings 会把它留在磁盘上。
//
// 只执行一次：marker 文件落在 userData，卸载不清理（`deleteAppDataOnUninstall: false`），
// 因此重装旧版不会二次重置用户的模型。

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopSettings } from "../shared/settings";

/** 该版本及以上的安装包首次启动时执行。 */
export const MODEL_RESET_SINCE_VERSION = "2.0.2";

/** `userData` 下的标记文件；存在即表示已执行过。 */
export const MODEL_RESET_MARKER = ".model-reset-2.0.2";

function versionParts(version: string): number[] {
  return version
    .trim()
    .split(/[.+-]/)
    .map((part) => Number.parseInt(part, 10))
    .map((n) => (Number.isFinite(n) ? n : 0));
}

/** `2.0.2` ≥ `2.0.2`；`2.1.0` ≥ `2.0.2`；`1.9.9` < `2.0.2`。 */
export function versionAtLeast(version: string, atLeast: string): boolean {
  const a = versionParts(version);
  const b = versionParts(atLeast);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

const ARRAY_HEADER = /^\s*\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/;
const TABLE_HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/;

function sectionKey(line: string): string | null {
  const array = ARRAY_HEADER.exec(line);
  if (array) return array[1]!.trim();
  const table = TABLE_HEADER.exec(line);
  if (table) return table[1]!.trim();
  return null;
}

/** `model.profiles` / `model.routing` / `model.routing.by_approval_mode`. */
function isModelProfileSection(key: string): boolean {
  return key === "model.profiles" || key === "model.routing" || key.startsWith("model.routing.");
}

/**
 * 删除 config.toml 里的模型 profile 与路由段，其它内容（`[model]` 预算、`[permissions]`、
 * `[[mcp.servers]]` 等）逐字保留。
 */
export function stripModelProfileSections(text: string): { text: string; removed: number } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let removed = 0;
  let dropping = false;
  for (const line of lines) {
    const key = sectionKey(line);
    if (key !== null) {
      dropping = isModelProfileSection(key);
      if (dropping) {
        removed += 1;
        continue;
      }
    }
    if (!dropping) out.push(line);
  }
  // 段落删除会留下连续空行；收敛成单个空行，并去掉首尾空行。
  const collapsed: string[] = [];
  for (const line of out) {
    if (line.trim() === "" && (collapsed.length === 0 || collapsed[collapsed.length - 1]!.trim() === "")) continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1]!.trim() === "") collapsed.pop();
  const body = collapsed.join("\n");
  const next = body === "" ? "" : `${body}\n`;
  return { text: eol === "\r\n" ? next.replace(/\n/g, "\r\n") : next, removed };
}

export interface ResetUserModelsOptions {
  /** `app.getVersion()`。 */
  version: string;
  userDataDir: string;
  /** 用户 daemon 的 config.toml 路径。 */
  configFile: string;
  log: Logger;
  /** 强制执行（测试 / 内部重置用），忽略版本与 marker。 */
  force?: boolean;
}

/**
 * 返回 `true` 表示本次启动刚执行了重置，调用方需要把 `settings` 里的模型字段清空并落盘。
 * 已经执行过（marker 存在）或版本低于 2.0.2 时返回 `false`，config.toml 不动。
 */
export function resetUserModelsOnce(opts: ResetUserModelsOptions): boolean {
  const marker = path.join(opts.userDataDir, MODEL_RESET_MARKER);
  if (!opts.force) {
    if (fs.existsSync(marker)) return false;
    if (!versionAtLeast(opts.version, MODEL_RESET_SINCE_VERSION)) return false;
  }
  try {
    fs.mkdirSync(opts.userDataDir, { recursive: true });
    fs.writeFileSync(marker, `${opts.version}\n`, "utf8");
  } catch (e) {
    opts.log.warn(`model reset marker write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const current = fs.readFileSync(opts.configFile, "utf8");
    const { text, removed } = stripModelProfileSections(current);
    if (text !== current) {
      fs.writeFileSync(`${opts.configFile}.bak`, current, { mode: 0o600 });
      fs.writeFileSync(opts.configFile, text, "utf8");
    }
    opts.log.info(`2.0.2 model reset: cleared local models (${removed} config section(s) removed)`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      opts.log.warn(`2.0.2 model reset: config.toml cleanup skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return true;
}

/** `settings.json` 里所有模型相关字段的重置值。 */
export function modelResetSettingsPatch(): Partial<DesktopSettings> {
  return {
    models: [],
    presets: [],
    provider: "",
    modelId: "",
    baseUrl: "",
    disabledDaemonProfiles: [],
  };
}
