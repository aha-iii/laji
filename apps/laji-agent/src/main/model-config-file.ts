// Read/write daemon config.toml for Desktop-managed model profiles and AUTO routing.
// Org model profiles are pulled by lajid from control-api SyncPlan.

import * as fs from "node:fs";
import * as path from "node:path";

import { withAutoModels } from "../shared/auto-models";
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

  syncModels(
    models: readonly UserModelEntry[],
    resolveApiKey?: (modelId: string) => string | null | undefined,
  ): { changed: boolean; path: string } {
    // Auto 的那几档不在 `settings.models` 里，每次写入前补在最前 —— 这里是 managed block
    // 的唯一写入者。`by_approval_mode` 固定指向 `shared/auto-models.ts` 的第一项。
    const all = withAutoModels(models);
    let current: string | null;
    try {
      current = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") current = null;
      else throw e;
    }
    const { text, changed } = syncModelProfilesBlock(current, all, { resolveApiKey });
    if (!changed && current !== null) return { changed: false, path: this.file };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return { changed: true, path: this.file };
  }
}
