// Packaged internal-test builds ship `resources/internal-test/` (config.toml,
// local-api-keys.json, optional default-settings.json). On first launch we seed
// the daemon config directory and load bundled API keys so the installer works
// without manual setup.

import * as fs from "node:fs";
import * as path from "node:path";

import { migrateDaemonConfig } from "@laji/client-core/daemon/config-migrate";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopSettings } from "../shared/settings";
import { normalizeSettings } from "../shared/settings";
import type { UserModelEntry } from "../shared/user-models";
import { mergeBundledDaemonConfig } from "./config-merge";
import { daemonConfigPath } from "./mcp-config-file";
import { loadDevLocalApiKeys } from "./secrets";

/** `process.resourcesPath/internal-test` when the directory exists. */
export function bundledInternalTestDir(): string | null {
  const dir = path.join(process.resourcesPath, "internal-test");
  return fs.existsSync(dir) ? dir : null;
}

export function bundledInternalTestKeysPath(): string | null {
  const dir = bundledInternalTestDir();
  if (!dir) return null;
  const file = path.join(dir, "local-api-keys.json");
  return fs.existsSync(file) ? file : null;
}

/** Load API keys bundled for internal-test installs. */
export function bundledInternalTestKeys(log: Logger): Record<string, string> {
  const file = bundledInternalTestKeysPath();
  if (!file) return {};
  return loadDevLocalApiKeys(file, log);
}

/** Minimal valid config for first launch when no bundled internal-test tree exists. */
const MINIMAL_DAEMON_CONFIG = `# laji-config-version = 1
# Laji daemon configuration (auto-seeded on first launch).
# Add API keys in Agent Settings → Models, or set env vars referenced below.

[permissions]
mode = "auto"

# Example profile (disabled until you add a key in Settings):
# [[model.profiles]]
# name = "default"
# provider = "openai_compatible"
# model_id = "gpt-4o-mini"
# api_key_env = "OPENAI_API_KEY"
`;

/** Write a minimal config.toml when neither bundled nor user config exists yet. */
export function ensureMinimalDaemonConfig(log: Logger): boolean {
  const dest = daemonConfigPath();
  if (fs.existsSync(dest)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, MINIMAL_DAEMON_CONFIG, "utf8");
  log.info(`seeded minimal daemon config (${dest})`);
  return true;
}

/** Bundled internal-test config first, then minimal seed; always run migrations. */
export function ensureDaemonConfig(log: Logger): boolean {
  const seeded = ensureBundledDaemonConfig(log) || ensureMinimalDaemonConfig(log);
  migrateDaemonConfig(daemonConfigPath(), log);
  return seeded;
}

/** Copy bundled `config.toml` into the daemon config dir when none exists yet. */
export function ensureBundledDaemonConfig(log: Logger): boolean {
  const dir = bundledInternalTestDir();
  if (!dir) return false;
  const src = path.join(dir, "config.toml");
  if (!fs.existsSync(src)) {
    log.warn("bundled internal-test missing config.toml");
    return false;
  }
  const dest = daemonConfigPath();
  if (fs.existsSync(dest)) {
    log.info(`daemon config already exists (${dest}); not overwriting`);
    return false;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  log.info(`seeded daemon config from bundled internal-test (${dest})`);
  return true;
}

/**
 * Merge the bundled `config.toml` into an existing user config, section by section.
 *
 * Runs on every packaged boot rather than only on a fresh install: a target machine that
 * ran an older build already has a `config.toml`, and skipping it there is what left model
 * parameters and the web-search keys behind. Sections another owner writes every boot
 * (`[permissions]`, `[security*]`, `[[mcp.servers]]`, the managed model block) are never
 * touched; see `./config-merge`.
 *
 * The previous content is kept next to the file as `<config>.bak` before any write.
 */
export function mergeBundledConfigFile(log: Logger): boolean {
  const dir = bundledInternalTestDir();
  if (!dir) return false;
  const src = path.join(dir, "config.toml");
  const dest = daemonConfigPath();
  if (!fs.existsSync(src) || !fs.existsSync(dest)) return false;

  let bundled: string;
  let current: string;
  try {
    bundled = fs.readFileSync(src, "utf8");
    current = fs.readFileSync(dest, "utf8");
  } catch (e) {
    log.warn(`config merge skipped (unreadable): ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }

  const { text, applied, skipped } = mergeBundledDaemonConfig(current, bundled);
  if (text === current) return false;
  try {
    fs.writeFileSync(`${dest}.bak`, current, { mode: 0o600 });
    fs.writeFileSync(dest, text, "utf8");
  } catch (e) {
    log.warn(`config merge write failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  const skippedNote = skipped.length > 0 ? `; managed by Settings: ${skipped.join(", ")}` : "";
  log.info(`daemon config merged from bundled internal-test (applied: ${applied.join(", ") || "none"}${skippedNote})`);
  return true;
}

/** `models` carried by `internal-test/default-settings.json`, or `[]` when it has none. */
export function bundledDefaultModels(log: Logger): UserModelEntry[] {
  const dir = bundledInternalTestDir();
  if (!dir) return [];
  const file = path.join(dir, "default-settings.json");
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { models?: unknown };
    const raw = parsed.models;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    // Reuse the settings normalizer so bundled ids get the same repair as a saved file.
    return normalizeSettings({ models: raw }).models;
  } catch (e) {
    log.warn(`bundled default-settings.json invalid: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** Apply bundled defaults on a fresh install (before onboarding is marked done). */export function applyBundledDefaultSettings(current: DesktopSettings, log: Logger): DesktopSettings {
  const dir = bundledInternalTestDir();
  if (!dir || current.onboardingDone) return current;
  const file = path.join(dir, "default-settings.json");
  if (!fs.existsSync(file)) return current;
  try {
    const patch = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DesktopSettings>;
    // 2.0.2：模型不进 settings。内置 auto 的两个 profile 由 `builtin-auto-models` 渲染进
    // config.toml，`settings.models` 保持为空，选择器里只有 auto。
    const uiDefaults: Partial<DesktopSettings> = { ...patch };
    delete uiDefaults.models;
    delete uiDefaults.presets;
    delete uiDefaults.provider;
    delete uiDefaults.modelId;
    delete uiDefaults.baseUrl;
    delete uiDefaults.disabledDaemonProfiles;
    log.info("applied bundled default settings (internal-test build)");
    return { ...current, ...uiDefaults };
  } catch (e) {
    log.warn(`bundled default-settings.json invalid: ${e instanceof Error ? e.message : String(e)}`);
    return current;
  }
}
