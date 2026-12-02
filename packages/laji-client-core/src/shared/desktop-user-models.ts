// Agent → Laji Code：用户模型清单（composer「自定义模型」区的唯一来源）。
//
// 为什么需要：两个宿主都把自己的 `mergeModelOptions(settings.model, catalog)` 结果喂给同一个
// composer picker，但 `settings.model` 里的 `userModels` / `disabledDaemonProfiles` 只有 Agent
// 有 —— 它们来自 Agent 的 `User/settings.json`，而 Code 的 `readSessionSettings()` 从来填不了
// 这两个字段。结果同一个模型在 Agent 出现在「自定义模型」，在 Code 却被当成内置 profile 列出，
// 或者（用了 disabledDaemonProfiles 时）根本不该出现却出现了。
//
// 这两个字段是 Agent settings 的视图，而 Code 的 user data dir 不是 Agent 的，所以照
// `desktop-ui-prefs.json` 的范式单向广播一份：Agent 写 `{dataRoot}/desktop-user-models.json`，
// Code 读到 `ModelSettings` 里。**只放 picker 需要的字段**（`UserModelRef` + 禁用名单），
// API key 绝不入内。

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";
import type { UserModelRef } from "./models";

export const DESKTOP_USER_MODELS_VERSION = 1;

export interface DesktopUserModelsFile {
  version: 1;
  updatedAtMs: number;
  /** Same shape the picker consumes; `label` is the Agent's already-resolved display label. */
  models: UserModelRef[];
  /** Daemon profile names the user switched off; the picker must not offer them. */
  disabledDaemonProfiles: string[];
}

export function emptyDesktopUserModelsFile(): DesktopUserModelsFile {
  return { version: DESKTOP_USER_MODELS_VERSION, updatedAtMs: 0, models: [], disabledDaemonProfiles: [] };
}

export function desktopUserModelsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-user-models.json");
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

/** Unknown / mistyped fields are dropped, so a bad row cannot fabricate a model. */
function parseModelRef(raw: unknown): UserModelRef | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  if (id === "") return null;
  const label = str(o.label);
  const accountId = str(o.accountId);
  const accountLabel = str(o.accountLabel);
  return {
    id,
    presetId: str(o.presetId),
    modelId: str(o.modelId),
    baseUrl: str(o.baseUrl),
    enabled: o.enabled !== false,
    ...(label === "" ? {} : { label }),
    ...(accountId === "" ? {} : { accountId }),
    ...(accountLabel === "" ? {} : { accountLabel }),
    ...(typeof o.supportsReasoning === "boolean" ? { supportsReasoning: o.supportsReasoning } : {}),
  };
}

export function parseDesktopUserModels(raw: string): DesktopUserModelsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyDesktopUserModelsFile();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return emptyDesktopUserModelsFile();
  const o = parsed as Record<string, unknown>;
  if (o.version !== DESKTOP_USER_MODELS_VERSION) return emptyDesktopUserModelsFile();
  const models: UserModelRef[] = [];
  if (Array.isArray(o.models)) {
    for (const entry of o.models) {
      const model = parseModelRef(entry);
      if (model !== null) models.push(model);
    }
  }
  return {
    version: DESKTOP_USER_MODELS_VERSION,
    updatedAtMs: typeof o.updatedAtMs === "number" && Number.isFinite(o.updatedAtMs) ? o.updatedAtMs : 0,
    models,
    disabledDaemonProfiles: stringList(o.disabledDaemonProfiles),
  };
}

/** `{}`-equivalent when the Agent has never published; never throws. */
export function readDesktopUserModels(env: NodeJS.ProcessEnv = process.env): DesktopUserModelsFile {
  try {
    return parseDesktopUserModels(fs.readFileSync(desktopUserModelsPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyDesktopUserModelsFile();
    throw e;
  }
}

export function writeDesktopUserModels(
  file: DesktopUserModelsFile,
  env: NodeJS.ProcessEnv = process.env,
): DesktopUserModelsFile {
  const filePath = desktopUserModelsPath(env);
  const payload: DesktopUserModelsFile = {
    version: DESKTOP_USER_MODELS_VERSION,
    updatedAtMs: Date.now(),
    models: file.models.map((m) => parseModelRef(m)).filter((m): m is UserModelRef => m !== null),
    disabledDaemonProfiles: stringList(file.disabledDaemonProfiles),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return payload;
}

/** Stable string for change detection (`fs.watchFile` fires per poll, not per change). */
export function desktopUserModelsKey(file: DesktopUserModelsFile): string {
  return JSON.stringify([file.version, file.models, file.disabledDaemonProfiles]);
}
