import * as path from "node:path";

import { APP_STATE_FILE_NAME, SETTINGS_FILE_NAME, USER_DIR_NAME } from "../shared/user-data-layout";

/** @deprecated Legacy session file; migrated into `User/settings.json`. */
export function legacyStatePath(userDataDir: string): string {
  return path.join(userDataDir, APP_STATE_FILE_NAME);
}

export function userSettingsPath(userDataDir: string): string {
  return path.join(userDataDir, USER_DIR_NAME, SETTINGS_FILE_NAME);
}

/** @deprecated Use `userSettingsPath`. */
export function appStatePath(userDataDir: string): string {
  return legacyStatePath(userDataDir);
}
