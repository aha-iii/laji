/**
 * 平台键：catalog 用它指定「某系统某架构的那份产物」。
 *
 * 桌宠这类插件发布的是编译好的可执行文件，一台机器只能跑自己那一份。若每份
 * 产物都写成一行独立的 catalog 条目，同一个插件会在市场里出现四五次，其中
 * 只有一次能装。所以统一成一张 `assets` 表，键就是这里的字面量。
 */
export type PluginPlatformKey =
  | "win-x64"
  | "win-arm64"
  | "mac-arm64"
  | "mac-x64"
  | "linux-x64"
  | "linux-arm64";

/** 全部合法键，顺序仅用于「已发布：a、b」这类提示。 */
export const PLUGIN_PLATFORM_KEYS: readonly PluginPlatformKey[] = [
  "win-x64",
  "win-arm64",
  "mac-arm64",
  "mac-x64",
  "linux-x64",
  "linux-arm64",
];

function normOs(value: string): "win" | "mac" | "linux" | null {
  const v = value.trim().toLowerCase();
  if (v === "win" || v === "win32" || v === "windows") return "win";
  if (v === "mac" || v === "macos" || v === "darwin" || v === "osx") return "mac";
  if (v === "linux") return "linux";
  return null;
}

function normArch(value: string): "x64" | "arm64" | null {
  const v = value.trim().toLowerCase();
  if (v === "x64" || v === "amd64" || v === "x86_64") return "x64";
  if (v === "arm64" || v === "aarch64") return "arm64";
  return null;
}

/** `node:process` 的 platform/arch 直接对应一个平台键；不认识的架构返回 null。 */
export function pluginPlatformKey(
  platform: string,
  arch: string,
): PluginPlatformKey | null {
  const os = normOs(platform);
  const cpu = normArch(arch);
  if (os === null || cpu === null) return null;
  return `${os}-${cpu}` as PluginPlatformKey;
}

/**
 * 当前进程的平台键。走 `globalThis` 而不是直接读 `process`：这个模块也会被
 * 渲染进程打包进去，那里没有 `process`。
 */
export function currentPluginPlatform(): PluginPlatformKey | null {
  const proc = (globalThis as { process?: { platform?: string; arch?: string } }).process;
  return pluginPlatformKey(proc?.platform ?? "", proc?.arch ?? "");
}

/**
 * catalog 里 `assets` 的键放宽匹配：`macOS-arm64`、`darwin/aarch64`、`Windows_x64`
 * 都算数。目录是人手写的，因为一个大小写或别名就「按系统挑包」失效太难查。
 */
function canonicalKey(raw: string): PluginPlatformKey | null {
  const parts = raw.trim().toLowerCase().replace(/x86_64$/, "x64").split(/[-_/\s]+/).filter((p) => p !== "");
  if (parts.length !== 2) return null;
  const os = normOs(parts[0] ?? "");
  const cpu = normArch(parts[1] ?? "");
  if (os === null || cpu === null) return null;
  return `${os}-${cpu}` as PluginPlatformKey;
}

/** `assets` 表里声明的平台键（已归一化、去重、按固定顺序）。 */
export function declaredPlatforms(
  assets: Record<string, string> | undefined,
): PluginPlatformKey[] {
  if (assets === undefined) return [];
  const seen = new Set<PluginPlatformKey>();
  for (const raw of Object.keys(assets)) {
    const key = canonicalKey(raw);
    if (key !== null) seen.add(key);
  }
  return PLUGIN_PLATFORM_KEYS.filter((k) => seen.has(k));
}

/**
 * 按当前系统从 `assets` 里挑一份产物。
 *
 * `null` = 这台机器没有对应产物（或表里根本没有它这个平台），调用方要据此说
 * 「暂不支持」而不是拿默认 asset 硬装——那正是「装了没用」的来路。
 */
export function pickPlatformAsset(
  assets: Record<string, string> | undefined,
  key: PluginPlatformKey | null,
): { key: PluginPlatformKey; asset: string } | null {
  if (assets === undefined || key === null) return null;
  for (const [raw, asset] of Object.entries(assets)) {
    if (canonicalKey(raw) !== key) continue;
    const name = typeof asset === "string" ? asset.trim() : "";
    if (name === "") continue;
    return { key, asset: name };
  }
  return null;
}
