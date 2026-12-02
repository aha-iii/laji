import * as fs from "node:fs";

import { nativeTheme } from "electron";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  desktopThemeSyncPath,
  readDesktopThemeSync,
  writeDesktopThemeSync,
  type DesktopThemeSync,
} from "@laji/client-core/shared/desktop-theme-sync";

import { resolveTheme, type ThemePreference } from "../shared/settings";

/** Publish the current desktop theme for laji-vscode to consume. */
export function publishDesktopThemeSync(preference: ThemePreference): DesktopThemeSync {
  return writeDesktopThemeSync({
    preference,
    effective: resolveTheme(preference, nativeTheme.shouldUseDarkColors),
  });
}

export interface DesktopThemeWatch {
  dispose(): void;
}

/**
 * 接收 laji-vscode 写进桥接文件的主题。
 *
 * 这条链路原本只有桌面端 → Code 一个方向（`theme` 故意不进共享设置文档），所以 Code 里改主题
 * 只会改它自己和工作台，桌面窗口一直是旧值。方向补成双向后以文件里的 `preference` 为准。
 *
 * 轮询而不是 `fs.watch`：文件在 Code 首次保存前并不存在，同 `watchSharedSettings`。
 * 应用走 `settings:set`，它会用同一个 preference 重新发布文件——下一轮看到 preference 没变就停，
 * 两端不会互相回声。
 */
export function watchDesktopThemeSync(
  current: () => ThemePreference,
  apply: (preference: ThemePreference) => void,
  log: Logger,
  env: NodeJS.ProcessEnv = process.env,
): DesktopThemeWatch {
  const file = desktopThemeSyncPath(env);
  let lastKey: string | null = null;

  const run = (): void => {
    let sync: DesktopThemeSync | null;
    try {
      sync = readDesktopThemeSync(env);
    } catch (e) {
      log.warn(`desktop theme read failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!sync) return;
    const key = `${sync.preference}:${sync.updatedAtMs}`;
    if (key === lastKey) return;
    lastKey = key;
    if (sync.preference === current()) return;
    apply(sync.preference);
  };

  run();
  fs.watchFile(file, { interval: 500 }, run);
  return {
    dispose(): void {
      fs.unwatchFile(file, run);
    },
  };
}
