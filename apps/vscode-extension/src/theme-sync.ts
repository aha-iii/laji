// Apply Laji Agent theme preference to the VS Code workbench.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  VSCODE_DARK_COLOR_THEME,
  VSCODE_LIGHT_COLOR_THEME,
  desktopThemeSyncPath,
  parseDesktopThemeSync,
  readDesktopThemeSync,
  writeDesktopThemeSync,
  type DesktopThemePreference,
  type DesktopThemeSync,
} from "@laji/client-core/shared/desktop-theme-sync";
import * as vscode from "vscode";

let lastAppliedKey = "";

function syncKey(sync: DesktopThemeSync): string {
  return `${sync.preference}:${sync.effective}:${sync.updatedAtMs}`;
}

function syncFromEnv(): DesktopThemeSync | null {
  const effective = process.env.NERVE_DESKTOP_THEME?.trim();
  const preference = process.env.NERVE_DESKTOP_THEME_PREF?.trim();
  if (effective !== "light" && effective !== "dark") return null;
  if (preference !== "system" && preference !== "light" && preference !== "dark") {
    return { preference: effective, effective, updatedAtMs: 0 };
  }
  return { preference, effective, updatedAtMs: 0 };
}

async function applyDesktopThemeSync(sync: DesktopThemeSync, log: Logger): Promise<void> {
  const key = syncKey(sync);
  if (key === lastAppliedKey) return;
  lastAppliedKey = key;

  const cfg = vscode.workspace.getConfiguration();
  const target = vscode.ConfigurationTarget.Global;

  if (sync.preference === "system") {
    await cfg.update("window.autoDetectColorScheme", true, target);
    await cfg.update("workbench.preferredDarkColorTheme", VSCODE_DARK_COLOR_THEME, target);
    await cfg.update("workbench.preferredLightColorTheme", VSCODE_LIGHT_COLOR_THEME, target);
    log.info(`desktop theme sync: follow system (effective hint=${sync.effective})`);
    return;
  }

  const themeId = sync.effective === "dark" ? VSCODE_DARK_COLOR_THEME : VSCODE_LIGHT_COLOR_THEME;
  await cfg.update("window.autoDetectColorScheme", false, target);
  if (cfg.get<string>("workbench.colorTheme") !== themeId) {
    await cfg.update("workbench.colorTheme", themeId, target);
  }
  log.info(`desktop theme sync: ${sync.preference} → ${themeId}`);
}

/**
 * 在设置页里改「主题」时立刻把工作台主题切过去。
 * 这条链路原本只有桌面端会走（它写 desktop-theme.json，本扩展读），
 * 纯 VS Code 场景没人写那个文件，于是主题只对设置页自己有影响、其它视图照旧跟着宿主主题。
 */
export async function applyLajiThemePreference(
  preference: DesktopThemePreference,
  log: Logger,
): Promise<void> {
  const effective =
    preference === "system"
      ? vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light
        ? "light"
        : "dark"
      : preference;
  // 同时写回桥接文件：否则残留的桌面端旧值会被 2s 轮询/文件监听重新应用，把刚选的主题拽回去。
  const sync = writeDesktopThemeSync({ preference, effective });
  await applyDesktopThemeSync(sync, log);
}

async function applyFromSources(log: Logger): Promise<void> {
  const sync = readDesktopThemeSync() ?? syncFromEnv();
  if (!sync) return;
  await applyDesktopThemeSync(sync, log);
}

export function installDesktopThemeSync(context: vscode.ExtensionContext, log: Logger): void {
  // Defer so theme writes do not block workbench restore / agent panel reveal.
  setTimeout(() => void applyFromSources(log), 0);

  const file = desktopThemeSyncPath();
  try {
    fs.watchFile(file, { interval: 1000 }, () => {
      void applyFromSources(log);
    });
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`desktop theme watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void applyFromSources(log);
    }),
  );

  // Seed file may appear after the extension activates (desktop writes on editor open).
  const poll = setInterval(() => {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const sync = parseDesktopThemeSync(raw);
      if (sync && syncKey(sync) !== lastAppliedKey) void applyDesktopThemeSync(sync, log);
    } catch {
      // missing until first desktop publish
    }
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
}
