// Packaged Laji Code (Code OSS fork): discover sidecar binaries and internal-test
// seeds under `<install>/resources/{bin,internal-test}`.
//
// Combined Agent installs embed Code at `resources/laji-code/`; sidecar lives at
// the Agent root `resources/bin` (sibling of `laji-code`).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as vscode from "vscode";

import { migrateDaemonConfig } from "@laji/client-core/daemon/config-migrate";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { daemonConfigPath as lajiAssetsDaemonConfigPath } from "@laji/client-core/shared/laji-assets";

const PACKAGED_START_TIMEOUT_MS = 90_000;

/** `<install>/resources/app` → install root (parent of `resources`). */
export function resolveCodeInstallRoot(): string | null {
  const appRoot = vscode.env.appRoot;
  if (!appRoot) return null;
  const parts = appRoot.split(/[/\\]/);
  const n = parts.length;
  if (n < 2 || parts[n - 1] !== "app" || parts[n - 2] !== "resources") return null;
  return path.join(...parts.slice(0, n - 2));
}

function sidecarBinaryNames(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? ["laji.exe"] : ["laji"];
}

function dirHasSidecar(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  return sidecarBinaryNames(platform).some((name) => fs.existsSync(path.join(dir, name)));
}

/** Candidate sidecar directories for standalone Code and Agent+embedded Code layouts. */
export function packagedSidecarBinCandidates(installRoot: string | null): string[] {
  if (!installRoot) return [];
  const out: string[] = [];
  const push = (dir: string) => {
    const normalized = path.normalize(dir);
    if (!out.includes(normalized)) out.push(normalized);
  };
  push(path.join(installRoot, "resources", "bin"));
  if (path.basename(installRoot) === "laji-code") {
    push(path.join(installRoot, "..", "bin"));
  }
  return out;
}

export function packagedBinDir(): string | null {
  const root = resolveCodeInstallRoot();
  for (const dir of packagedSidecarBinCandidates(root)) {
    if (dirHasSidecar(dir)) return dir;
  }
  return null;
}

/** Candidate internal-test bundle dirs (standalone + combined embed). */
export function packagedInternalTestCandidates(installRoot: string | null): string[] {
  if (!installRoot) return [];
  const out: string[] = [];
  const push = (dir: string) => {
    const normalized = path.normalize(dir);
    if (!out.includes(normalized)) out.push(normalized);
  };
  push(path.join(installRoot, "resources", "internal-test"));
  if (path.basename(installRoot) === "laji-code") {
    push(path.join(installRoot, "..", "internal-test"));
  }
  return out;
}

export function packagedInternalTestDir(): string | null {
  const root = resolveCodeInstallRoot();
  for (const dir of packagedInternalTestCandidates(root)) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

/** Mirrors laji-agent `daemonConfigPath`: the root lives in `@laji/client-core/shared/laji-assets`. */
export function daemonConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return lajiAssetsDaemonConfigPath(env, platform, home);
}

function readApiKeysFile(filePath: string, log: Logger): Record<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`bundled local-api-keys unreadable (${filePath}): ${e instanceof Error ? e.message : String(e)}`);
    }
    return {};
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim() !== "" && !v.includes("REPLACE")) out[k.trim()] = v.trim();
    }
    return out;
  } catch (e) {
    log.warn(`bundled local-api-keys invalid JSON (${filePath}): ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

const MINIMAL_DAEMON_CONFIG = `# laji-config-version = 1
# Laji daemon configuration (auto-seeded on first launch).
# Configure models in Settings or add [[model.profiles]] here.

[permissions]
mode = "auto"
`;

export function ensureMinimalDaemonConfig(log: Logger): boolean {
  const dest = daemonConfigPath();
  if (fs.existsSync(dest)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, MINIMAL_DAEMON_CONFIG, "utf8");
  log.info(`seeded minimal daemon config (${dest})`);
  return true;
}

export function ensureDaemonConfig(log: Logger): boolean {
  const seeded = ensureBundledDaemonConfig(log) || ensureMinimalDaemonConfig(log);
  migrateDaemonConfig(daemonConfigPath(), log);
  return seeded;
}

/** Seed `%LOCALAPPDATA%\\laji\\config.toml` from bundled internal-test on first run. */
export function ensureBundledDaemonConfig(log: Logger): boolean {
  const dir = packagedInternalTestDir();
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

export function loadBundledApiKeys(log: Logger): Record<string, string> {
  const dir = packagedInternalTestDir();
  if (!dir) return {};
  const file = path.join(dir, "local-api-keys.json");
  if (!fs.existsSync(file)) return {};
  const keys = readApiKeysFile(file, log);
  if (Object.keys(keys).length > 0) {
    log.info(`bundled API keys loaded (${Object.keys(keys).join(", ")})`);
  }
  return keys;
}

/** Env vars injected when spawning engine from a packaged install. */
export function buildPackagedSpawnEnv(log: Logger): Record<string, string> {
  const out: Record<string, string> = {};
  const binDir = packagedBinDir();
  if (binDir) {
    const sep = path.delimiter;
    const pathPrefix = process.env.PATH?.includes(binDir) ? process.env.PATH : `${binDir}${sep}${process.env.PATH ?? ""}`;
    out.PATH = pathPrefix;
  }
  for (const [k, v] of Object.entries(loadBundledApiKeys(log))) {
    if (v) out[k] = v;
  }
  return out;
}

export function packagedStartTimeoutMs(): number | undefined {
  const root = resolveCodeInstallRoot();
  if (packagedSidecarBinCandidates(root).some((dir) => dirHasSidecar(dir))) {
    return PACKAGED_START_TIMEOUT_MS;
  }
  return undefined;
}

const BUNDLED_DEFAULTS_KEY = "laji.bundledDefaultsApplied";

/** Apply bundled default-settings.json to workspace configuration on first run. */
export async function applyBundledDefaultSettings(
  context: vscode.ExtensionContext,
  log: Logger,
): Promise<void> {
  const dir = packagedInternalTestDir();
  if (!dir) return;
  if (context.globalState.get<boolean>(BUNDLED_DEFAULTS_KEY, false)) return;
  const file = path.join(dir, "default-settings.json");
  if (!fs.existsSync(file)) return;
  try {
    const patch = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const cfg = vscode.workspace.getConfiguration("nerve.agent");
    for (const [key, value] of Object.entries(patch)) {
      if (key === "onboardingDone") continue;
      await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    }
    await context.globalState.update(BUNDLED_DEFAULTS_KEY, true);
    log.info("applied bundled default settings (internal-test build)");
  } catch (e) {
    log.warn(`bundled default-settings.json invalid: ${e instanceof Error ? e.message : String(e)}`);
  }
}
