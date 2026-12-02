// API key storage. The key is encrypted with Electron `safeStorage` (OS keychain
// / DPAPI / libsecret backed) and written to `userData/secrets.bin`; it is only
// ever decrypted in the main process to inject `LAJI_API_KEY` into the
// daemon child (see daemon.ts). When the OS provides no encryption backend the
// app refuses to store a key instead of falling back to plaintext.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execSync } from "node:child_process";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { SecretStatus } from "../shared/desktop-messages";
import type { DesktopSettings } from "../shared/settings";
import {
  CURSOR_INFERENCE_DAEMON_API_KEY,
  isLocalCursorInferenceHost,
} from "../shared/cursor-inference";
import { apiKeyEnvNamesForPreset } from "../shared/providers";
import { modelApiKeyEnv } from "../shared/user-models";

/** Subset of Electron's `safeStorage` used here; injected so tests can supply a fake. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface SecretsFile {
  version: number;
  /** base64 of the safeStorage ciphertext (legacy global key). */
  apiKey?: string;
  /** Per-model encrypted keys (base64 ciphertext per model id). */
  modelKeys?: Record<string, string>;
}

const SECRETS_FILE_VERSION = 2;
const SECRETS_FILE_VERSION_LEGACY = 1;

export class SecretStore {
  private cached: string | null | undefined;
  private cachedModelKeys: Record<string, string> | undefined;

  constructor(
    private readonly file: string,
    private readonly safe: SafeStorageLike,
    private readonly log: Logger,
  ) {}

  status(): SecretStatus {
    const present = this.apiKey() !== null;
    const envPresent = envApiKey(process.env) !== null;
    return {
      present,
      envPresent,
      effective: present || envPresent,
      encryptionAvailable: this.safe.isEncryptionAvailable(),
    };
  }

  /** Decrypted API key, or null when none is stored / decryption fails. Cached after the first read. */
  apiKey(): string | null {
    if (this.cached !== undefined) return this.cached;
    const file = this.readFile();
    this.cached = file?.apiKey ?? null;
    return this.cached;
  }

  modelApiKey(modelId: string): string | null {
    const id = modelId.trim();
    if (id === "") return null;
    const keys = this.allModelKeys();
    const key = keys[id];
    return key !== undefined && key.trim() !== "" ? key : null;
  }

  modelKeyPresent(modelId: string): boolean {
    return this.modelApiKey(modelId) !== null;
  }

  /** Store a per-model key; empty string removes it. */
  setModelApiKey(modelId: string, key: string): void {
    const id = modelId.trim();
    if (id === "") return;
    const file = this.readFile() ?? { version: SECRETS_FILE_VERSION };
    const modelKeys = { ...(file.modelKeys ?? {}) };
    if (key.trim() === "") {
      delete modelKeys[id];
    } else {
      if (!this.safe.isEncryptionAvailable()) {
        throw new Error("OS encryption is not available (safeStorage); the API key was not stored");
      }
      modelKeys[id] = this.safe.encryptString(key.trim()).toString("base64");
    }
    this.writeFile({ ...file, version: SECRETS_FILE_VERSION, modelKeys });
    this.cachedModelKeys = undefined;
  }

  /** Store a new key; an empty string removes the stored key. Throws when encryption is unavailable. */
  setApiKey(key: string): void {
    if (key === "") {
      const file = this.readFile();
      if (file?.modelKeys && Object.keys(file.modelKeys).length > 0) {
        this.writeFile({ version: SECRETS_FILE_VERSION, modelKeys: file.modelKeys });
      } else {
        try {
          fs.unlinkSync(this.file);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
      this.cached = null;
      return;
    }
    if (!this.safe.isEncryptionAvailable()) {
      throw new Error("OS encryption is not available (safeStorage); the API key was not stored");
    }
    const file = this.readFile() ?? { version: SECRETS_FILE_VERSION };
    this.writeFile({
      ...file,
      version: SECRETS_FILE_VERSION,
      apiKey: this.safe.encryptString(key).toString("base64"),
    });
    this.cached = key;
  }

  private allModelKeys(): Record<string, string> {
    if (this.cachedModelKeys !== undefined) return this.cachedModelKeys;
    const file = this.readFile();
    const out: Record<string, string> = {};
    if (!file?.modelKeys) {
      this.cachedModelKeys = out;
      return out;
    }
    if (!this.safe.isEncryptionAvailable()) {
      this.cachedModelKeys = out;
      return out;
    }
    for (const [id, enc] of Object.entries(file.modelKeys)) {
      try {
        const plain = this.safe.decryptString(Buffer.from(enc, "base64"));
        if (plain.trim() !== "") out[id] = plain;
      } catch (e) {
        this.log.error(`model key ${id} could not be decrypted: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.cachedModelKeys = out;
    return out;
  }

  private readFile(): (SecretsFile & { apiKey?: string | null }) | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.log.error(`secrets file unreadable: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    try {
      const parsed = JSON.parse(text) as Partial<SecretsFile>;
      if (parsed.version !== SECRETS_FILE_VERSION && parsed.version !== SECRETS_FILE_VERSION_LEGACY) {
        this.log.warn("secrets file has an unknown layout; ignoring it");
        return null;
      }
      if (!this.safe.isEncryptionAvailable()) {
        this.log.warn("secrets file present but OS encryption is unavailable; stored keys cannot be used");
        return null;
      }
      let apiKey: string | null = null;
      if (typeof parsed.apiKey === "string") {
        const key = this.safe.decryptString(Buffer.from(parsed.apiKey, "base64"));
        apiKey = key === "" ? null : key;
      }
      return { version: parsed.version ?? SECRETS_FILE_VERSION_LEGACY, apiKey, modelKeys: parsed.modelKeys };
    } catch (e) {
      this.log.error(`secrets file could not be decrypted: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private writeFile(payload: SecretsFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  private read(): string | null {
    return this.apiKey();
  }
}

const DAEMON_API_KEY_ENV_NAMES = ["LAJI_API_KEY", "GROQ_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;

export const CURSOR_API_KEY_ENV = "CURSOR_API_KEY";

const HYDRATE_API_KEY_ENV_NAMES = [...DAEMON_API_KEY_ENV_NAMES, CURSOR_API_KEY_ENV, "DEEPSEEK_API_KEY"] as const;

/** Gitignored dev file: `apps/desktop/dev/local-api-keys.json` — paste keys for local runs. */
export function devLocalApiKeyCandidates(appRoot: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const file = "local-api-keys.json";
  const out: string[] = [path.join(appRoot, "dev", file)];
  const repo = env.LAJI_DEV_REPO?.trim();
  if (repo) out.push(path.join(repo, "apps", "desktop", "dev", file));
  return [...new Set(out)];
}

function readDevLocalApiKeysFile(filePath: string, log?: Logger): Record<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log?.warn(`dev local-api-keys unreadable (${filePath}): ${e instanceof Error ? e.message : String(e)}`);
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
    log?.warn(`dev local-api-keys invalid JSON (${filePath}): ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

/** Load and merge keys from one path or several candidate paths (first wins per key). */
export function loadDevLocalApiKeys(paths: string | string[] | undefined, log?: Logger): Record<string, string> {
  const list = paths === undefined ? [] : typeof paths === "string" ? [paths] : paths;
  const out: Record<string, string> = {};
  for (const p of list) {
    const chunk = readDevLocalApiKeysFile(p, log);
    for (const [k, v] of Object.entries(chunk)) {
      if (!out[k]) out[k] = v;
    }
  }
  if (Object.keys(out).length > 0) {
    log?.info(`dev API keys loaded (${Object.keys(out).join(", ")})`);
  }
  return out;
}

function firstEnvKey(env: NodeJS.ProcessEnv, names: readonly string[]): string | null {
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return null;
}

/** Inject per-model keys referenced by config.toml `api_key_env`. */
function injectModelProfileKeys(
  out: Record<string, string>,
  settings: Pick<DesktopSettings, "models">,
  secrets: SecretStore,
  env: NodeJS.ProcessEnv,
  devKeys: Record<string, string>,
): void {
  for (const m of settings.models) {
    const profileEnv = modelApiKeyEnv(m.id);
    const presetEnvNames = apiKeyEnvNamesForPreset(m.presetId);
    const key =
      secrets.modelApiKey(m.id)?.trim() ||
      devKeys[profileEnv]?.trim() ||
      devKeys[m.id]?.trim() ||
      firstEnvKey(devKeys, presetEnvNames) ||
      firstEnvKey(env, presetEnvNames) ||
      null;
    if (!key) continue;
    out[profileEnv] = key;
    for (const name of presetEnvNames) {
      if (!out[name]) out[name] = key;
    }
  }
}

/** Cursor Dashboard → Integrations keys are issued as `cursor_…` or `crsr_…`. */
export function looksLikeCursorApiKey(key: string): boolean {
  return /^(cursor_|crsr_)/i.test(key.trim());
}

/** Windows User-level env is not always visible to an already-running Electron dev shell; read once at startup. */
export function hydrateUserApiKeyEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== "win32") return;
  for (const name of HYDRATE_API_KEY_ENV_NAMES) {
    if (env[name]?.trim()) continue;
    const value = readWindowsUserEnv(name);
    if (value) env[name] = value;
  }
}

function readWindowsUserEnv(name: string): string | undefined {
  try {
    const escaped = name.replace(/'/g, "''");
    const out = execSync(
      `powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('${escaped}','User')"`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

function envApiKey(env: NodeJS.ProcessEnv): string | null {
  for (const name of DAEMON_API_KEY_ENV_NAMES) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return null;
}

/** Keys injected into the daemon child: control-plane sync + provider keys from OS env only. */
export function buildDaemonSpawnEnv(
  settings: Pick<DesktopSettings, "models">,
  secrets: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
  opts: { devKeysPath?: string | string[]; log?: Logger } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  const devKeys = loadDevLocalApiKeys(opts.devKeysPath, opts.log);
  for (const name of ["NERVE_CONTROL_API_URL", "NERVE_DAEMON_TOKEN", "NERVE_ORG_ID"] as const) {
    const v = env[name]?.trim();
    if (v) out[name] = v;
  }
  for (const name of DAEMON_API_KEY_ENV_NAMES) {
    const v = env[name]?.trim() ?? devKeys[name]?.trim();
    if (v) out[name] = v;
  }
  injectModelProfileKeys(out, settings, secrets, env, devKeys);
  for (const [k, v] of Object.entries(devKeys)) {
    if (v && !out[k]) out[k] = v;
  }
  const cursor = resolveCursorApiKey(secrets, env);
  if (cursor) out[CURSOR_API_KEY_ENV] = cursor;
  if (!isLocalCursorInferenceHost()) {
    out.LAJI_API_KEY = CURSOR_INFERENCE_DAEMON_API_KEY;
  }
  return out;
}

/** Key for daemon injection and connection probes: encrypted store, then env fallbacks. */
export function resolveDaemonApiKey(secrets: SecretStore, env: NodeJS.ProcessEnv = process.env): string | null {
  const stored = secrets.apiKey();
  if (stored !== null && stored.trim() !== "") return stored;
  return envApiKey(env);
}

/**
 * API key injected as `LAJI_API_KEY` for the daemon child (fallback when profile has no api_key_env).
 */
export function resolveDaemonInjectedApiKey(
  settings: Pick<DesktopSettings, "models">,
  secrets: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const m of settings.models) {
    if (!m.enabled) continue;
    const key = secrets.modelApiKey(m.id);
    if (key !== null && key.trim() !== "") return key;
  }
  return resolveDaemonApiKey(secrets, env);
}

/** Default Cursor SDK login file (`Cursor.auth.login()`); see @cursor/sdk credential-store. */
export function defaultCursorSdkAuthPath(home: string = os.homedir()): string {
  return path.join(home, ".cursor", "sdk", "auth.json");
}

function readCursorApiKeyFromSdkAuthFile(home: string = os.homedir()): string | null {
  const file = defaultCursorSdkAuthPath(home);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { apiKey?: unknown };
    const key = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
    return key !== "" && looksLikeCursorApiKey(key) ? key : null;
  } catch {
    return null;
  }
}

/**
 * Cursor Dashboard key for the Composer proxy.
 * Does not fall back to Groq/OpenAI env vars — those belong to `resolveDaemonApiKey`.
 */
export function resolveCursorApiKey(secrets: SecretStore, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env[CURSOR_API_KEY_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const stored = secrets.apiKey();
  if (stored !== null && stored.trim() !== "" && looksLikeCursorApiKey(stored)) return stored;
  return readCursorApiKeyFromSdkAuthFile();
}
