import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  desktopUserModelsKey,
  desktopUserModelsPath,
  emptyDesktopUserModelsFile,
  readDesktopUserModels,
  writeDesktopUserModels,
  type DesktopUserModelsFile,
} from "@laji/client-core/shared/desktop-user-models";

import { toModelSettings, type DesktopSettings } from "../shared/settings";
import { ensureModelAccounts, entryFromUserModelRef, type UserModelEntry } from "../shared/user-models";

/**
 * Publish the user's model list for laji-vscode to consume.
 *
 * Both hosts feed the same `mergeModelOptions(settings.model, catalog)` into their composer
 * picker, but `userModels` / `disabledDaemonProfiles` live in the Agent's settings — Code's
 * user data dir is not the Agent's, so it reads `{dataRoot}/desktop-user-models.json`
 * instead (see `packages/laji-client-core/src/shared/desktop-user-models.ts`).
 *
 * The list comes from `toModelSettings()`, i.e. the exact mapping the picker already uses;
 * there is no second mapping to drift.
 */
export function userModelsFileFromSettings(settings: DesktopSettings): DesktopUserModelsFile {
  return {
    ...emptyDesktopUserModelsFile(),
    models: [...(toModelSettings(settings).userModels ?? [])],
    disabledDaemonProfiles: [...(settings.disabledDaemonProfiles ?? [])],
  };
}

/** Skips the write when nothing the picker reads has changed. */
export function publishDesktopUserModels(settings: DesktopSettings): DesktopUserModelsFile {
  const next = userModelsFileFromSettings(settings);
  if (desktopUserModelsKey(readDesktopUserModels()) === desktopUserModelsKey(next)) return next;
  return writeDesktopUserModels(next);
}

/** A first-time Agent install can already have shared model settings from standalone Laji Code. */
export function loadPublishedUserModels(
  current: DesktopSettings,
  env: NodeJS.ProcessEnv = process.env,
): DesktopSettings {
  if (!fs.existsSync(desktopUserModelsPath(env))) return current;
  return settingsWithPublishedModels(current, readDesktopUserModels(env));
}

function settingsWithPublishedModels(current: DesktopSettings, incoming: DesktopUserModelsFile): DesktopSettings {
  if (desktopUserModelsKey(userModelsFileFromSettings(current)) === desktopUserModelsKey(incoming)) return current;
  const models = incoming.models
    .map((ref) => entryFromUserModelRef(ref))
    .filter((model): model is UserModelEntry => model !== null);
  return {
    ...current,
    models,
    modelAccounts: ensureModelAccounts(models, current.modelAccounts),
    disabledDaemonProfiles: [...incoming.disabledDaemonProfiles],
  };
}

export interface DesktopUserModelsWatch {
  dispose(): void;
}

/**
 * 接受 laji-vscode 写回的自定义模型清单。
 *
 * 这份文件本来是单向发布（Agent → Code 的 picker）；设置页现在也读它，所以在 Code 里增删/启停
 * 模型必须回到 Agent 的 settings，否则下一次 `applySettings` 发布时会被旧值盖掉。
 *
 * 应用走 `settings:set`（写盘 + 同步 `config.toml` 的 `[[model.profiles]]`）；它再发布时内容
 * 已经和文件一致，`publishDesktopUserModels` 直接跳过写盘，回声到此为止。
 */
export function watchDesktopUserModels(
  current: () => DesktopSettings,
  apply: (next: DesktopSettings) => void,
  log: Logger,
  env: NodeJS.ProcessEnv = process.env,
): DesktopUserModelsWatch {
  const file = desktopUserModelsPath(env);
  let lastKey: string | null = null;

  const run = (): void => {
    // This file is the *published* copy of our own settings list. Before the first publish it does
    // not exist — reading ENOENT as "the user has no models" wiped the bundled default models on
    // first boot (and the empty list then produced an unresolvable routing profile). Absent file
    // means "nothing to apply yet", never "empty list".
    if (!fs.existsSync(file)) return;
    let incoming: DesktopUserModelsFile;
    try {
      incoming = readDesktopUserModels(env);
    } catch (e) {
      log.warn(`desktop user models read failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const key = desktopUserModelsKey(incoming);
    if (key === lastKey) return;
    lastKey = key;

    const before = current();
    const next = settingsWithPublishedModels(before, incoming);
    if (next !== before) apply(next);
  };

  run();
  fs.watchFile(file, { interval: 500 }, run);
  return {
    dispose(): void {
      fs.unwatchFile(file, run);
    },
  };
}
