// Auto-update via electron-updater against the generic provider declared in
// electron-builder.yml (`publish`), whose URL comes from `NERVE_UPDATE_URL` at
// build time and ends up in `app-update.yml` next to the app resources.
//
// The feed is classified before electron-updater is loaded: a build carrying the
// placeholder URL (no feed configured) or a malformed one disables updates with a
// logged reason shown in Settings, instead of failing on the first check. The URL
// is read from `app-update.yml` rather than `autoUpdater.getFeedURL()`, which is
// deprecated in electron-updater 6 and answers with a fixed notice string.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { UpdaterStatus } from "../shared/desktop-messages";

/** Default injected by the build scripts when no feed is configured; a build carrying it has no update feed. */
const PLACEHOLDER_FEED = "https://updates.example.invalid/";

interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  logger: unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export class UpdaterService {
  private status: UpdaterStatus;
  private updater: AutoUpdaterLike | null = null;

  constructor(
    private readonly packaged: boolean,
    /** `<resourcesPath>/app-update.yml`; written by electron-builder when `publish` is configured. */
    private readonly updateConfigPath: string,
    private readonly log: Logger,
    private readonly onStatus: (s: UpdaterStatus) => void,
  ) {
    this.status = { state: "disabled", reason: packaged ? "no update feed configured" : "development build" };
  }

  get current(): UpdaterStatus {
    return this.status;
  }

  /** Load electron-updater lazily; returns false (with a logged reason) when updates cannot run. */
  init(): boolean {
    if (!this.packaged) {
      this.log.info("auto-update disabled: development build");
      return false;
    }
    const unusable = feedProblem(readFeedUrl(this.updateConfigPath));
    if (unusable !== null) {
      this.set({ state: "disabled", reason: unusable });
      this.log.info(`auto-update disabled: ${unusable}`);
      return false;
    }
    let mod: { autoUpdater: AutoUpdaterLike };
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require("electron-updater") as { autoUpdater: AutoUpdaterLike };
    } catch (e) {
      this.set({ state: "disabled", reason: `electron-updater unavailable: ${e instanceof Error ? e.message : String(e)}` });
      this.log.warn(this.status.state === "disabled" ? this.status.reason : "");
      return false;
    }
    const u = mod.autoUpdater;
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;
    u.logger = {
      info: (m: unknown) => this.log.info(`updater: ${String(m)}`),
      warn: (m: unknown) => this.log.warn(`updater: ${String(m)}`),
      error: (m: unknown) => this.log.error(`updater: ${String(m)}`),
      debug: () => undefined,
    };
    u.on("checking-for-update", () => this.set({ state: "checking" }));
    u.on("update-available", (info) => this.set({ state: "available", version: versionOf(info) }));
    u.on("update-not-available", () => this.set({ state: "none" }));
    u.on("update-downloaded", (info) => this.set({ state: "downloaded", version: versionOf(info) }));
    u.on("error", (err) => this.set({ state: "error", detail: err instanceof Error ? err.message : String(err) }));
    this.updater = u;
    this.set({ state: "none" });
    return true;
  }

  async check(): Promise<UpdaterStatus> {
    if (!this.updater) return this.status;
    try {
      await this.updater.checkForUpdates();
    } catch (e) {
      this.set({ state: "error", detail: e instanceof Error ? e.message : String(e) });
    }
    return this.status;
  }

  install(): void {
    if (!this.updater || this.status.state !== "downloaded") {
      this.log.warn("install requested but no update is downloaded");
      return;
    }
    this.updater.quitAndInstall(false, true);
  }

  private set(s: UpdaterStatus): void {
    this.status = s;
    this.onStatus(s);
  }
}

/**
 * Reason the feed cannot be used, or null when it looks like a real download
 * location. An unset `NERVE_UPDATE_URL` leaves a relative URL in app-update.yml,
 * which electron-updater would only reject on the first check.
 */
export function feedProblem(feed: string | null): string | null {
  if (feed === null) return "no update feed in resources/app-update.yml (publish not configured at build time)";
  if (feed.startsWith(PLACEHOLDER_FEED)) return "publish URL is the placeholder (NERVE_UPDATE_URL was not set at build time)";
  if (!/^https?:\/\/[^/]+/.test(feed)) return `publish URL is not an absolute http(s) URL: ${feed}`;
  return null;
}

/** `url` from an `app-update.yml`; null when the key is absent or empty. Quotes are stripped. */
export function parseUpdateFeedUrl(yaml: string): string | null {
  for (const line of yaml.split(/\r?\n/)) {
    const match = /^\s*url:\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    return value === "" ? null : value;
  }
  return null;
}

function readFeedUrl(configPath: string): string | null {
  try {
    return parseUpdateFeedUrl(fs.readFileSync(configPath, "utf8"));
  } catch {
    // Missing (publish not configured) or unreadable: both mean "no feed".
    return null;
  }
}

function versionOf(info: unknown): string {
  const v = (info as { version?: unknown } | null)?.version;
  return typeof v === "string" ? v : "?";
}
