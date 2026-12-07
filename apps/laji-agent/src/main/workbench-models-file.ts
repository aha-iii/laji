// 工作台模型池的磁盘侧：`userData/Studio/workbench-models.json`，全局一份。

import * as fs from "node:fs";
import * as path from "node:path";

import {
  WORKBENCH_MODELS_FILE_NAME,
  normalizeWorkbenchModels,
  type WorkbenchModelsFile,
} from "../shared/workbench-models";
import { STUDIO_SPACE_DIR_NAME } from "../shared/user-data-layout";

export function workbenchModelsFile(userDataDir: string): string {
  return path.join(userDataDir, STUDIO_SPACE_DIR_NAME, WORKBENCH_MODELS_FILE_NAME);
}

/** 读不到 / 读坏都给内置默认，界面永远有一份能用的清单。 */
export function readWorkbenchModels(userDataDir: string): WorkbenchModelsFile {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(workbenchModelsFile(userDataDir), "utf8"));
    return normalizeWorkbenchModels(raw);
  } catch {
    return normalizeWorkbenchModels(null);
  }
}

export function writeWorkbenchModels(
  userDataDir: string,
  config: WorkbenchModelsFile,
): WorkbenchModelsFile {
  const next = normalizeWorkbenchModels(config);
  const file = workbenchModelsFile(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}
