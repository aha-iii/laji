// Host-independent settings shared by Laji Agent (Electron) and Laji Code (VS Code).
//
// Three bridges already exist and each has a single writer:
//   `config.toml`            – engine sections the daemon owns (permissions, security, models)
//   `desktop-ui-prefs.json`  – chat view switches, desktop → Code projection
//   `desktop-theme.json`     – theme hint, desktop → Code
// What is left (run budgets, tool-result budgets, memory induction, monthly budget, locale,
// telemetry, composer control visibility) is a genuine user preference both hosts can edit,
// so it gets its own document with **field-level** writes: the hosts save whole settings
// objects, so sharing one whole object would be last-writer-wins.
//
// Design: `docs/design/settings-sync.md`.
//
// This file is the filesystem half; types and parsers live in `./shared-settings-schema`
// so browser bundles can import them without pulling `node:fs` in. It is re-exported here,
// so `@laji/client-core/shared/shared-settings` stays the one import for the main processes.

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";
import {
  SHARED_SETTINGS_VERSION,
  parseSharedSettings,
  parseSharedSettingsValues,
  sharedSettingsValuesKey,
  type SharedSettings,
  type SharedSettingsDocument,
  type SharedSettingsHost,
} from "./shared-settings-schema";

export * from "./shared-settings-schema";

export function sharedSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "laji-settings.json");
}

export function readSharedSettings(env: NodeJS.ProcessEnv = process.env): SharedSettingsDocument | null {
  try {
    return parseSharedSettings(fs.readFileSync(sharedSettingsPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write, same shape as `writeDesktopUiPrefs` (tmp + rename, `0o600`). */
export function writeSharedSettings(
  doc: SharedSettingsDocument,
  env: NodeJS.ProcessEnv = process.env,
): SharedSettingsDocument {
  const file = sharedSettingsPath(env);
  const payload: SharedSettingsDocument = {
    version: SHARED_SETTINGS_VERSION,
    rev: doc.rev,
    updatedBy: doc.updatedBy,
    values: parseSharedSettingsValues(doc.values),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

/**
 * Merge `patch` into the file, giving the host's own values precedence for the keys it sets.
 * Returns the document now on disk; when nothing changed the existing `rev` is kept and no
 * write happens, so two hosts agreeing on a value cannot ping-pong.
 */
export function patchSharedSettings(
  patch: SharedSettings,
  updatedBy: SharedSettingsHost,
  env: NodeJS.ProcessEnv = process.env,
): SharedSettingsDocument {
  const current = readSharedSettings(env) ?? {
    version: SHARED_SETTINGS_VERSION,
    rev: 0,
    updatedBy: "" as const,
    values: {},
  };
  const merged: SharedSettings = { ...current.values, ...parseSharedSettingsValues(patch) };
  if (sharedSettingsValuesKey(merged) === sharedSettingsValuesKey(current.values)) return current;
  return writeSharedSettings({ version: SHARED_SETTINGS_VERSION, rev: current.rev + 1, updatedBy, values: merged }, env);
}
