// Read/write daemon config.toml for local-only composer profile (Auto → Cursor proxy).
// Org model profiles are pulled by lajid from control-api SyncPlan.

import * as fs from "node:fs";
import * as path from "node:path";

import { syncModelProfilesBlock } from "../shared/model-config-sync";
import type { UserModelEntry } from "../shared/user-models";
import { daemonConfigPath } from "./mcp-config-file";

export { daemonConfigPath };

export class ModelConfigFile {
  constructor(readonly file: string = daemonConfigPath()) {}

  /** Ensures the managed block contains the local composer profile + auto routing only. */
  syncLocalComposerProfile(): { changed: boolean; path: string } {
    return this.syncModels([]);
  }

  syncModels(models: readonly UserModelEntry[], resolveApiKey?: (modelId: string) => string | null | undefined): { changed: boolean; path: string } {
    let current: string | null;
    try {
      current = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") current = null;
      else throw e;
    }
    const { text, changed } = syncModelProfilesBlock(current, models, { resolveApiKey });
    if (!changed && current !== null) return { changed: false, path: this.file };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return { changed: true, path: this.file };
  }
}
