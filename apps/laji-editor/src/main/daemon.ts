// Daemon integration for the desktop app: endpoint discovery, sidecar lookup,
// lifecycle (start / reconnect / restart via the upstream `DaemonManager`),
// credential injection for the child process and shutdown of a daemon this app
// started. Electron-free so the smoke harness and tests can drive it.
//
// Endpoint discovery is confined to `discoverEndpointPaths` below: the transport
// (Unix socket, loopback TCP with a bearer token, named pipe) is fully described
// by the two paths it returns, so a transport change only touches this function.

import * as os from "node:os";

import { DaemonManager } from "@laji/client-core/daemon/lifecycle";
import type { LifecycleConfig, Logger } from "@laji/client-core/daemon/lifecycle";
import type { DaemonClient } from "@laji/client-core/daemon/client";
import { describeError } from "@laji/client-core/daemon/errors";
import { resolveEndpointFilePath, resolveSocketPath } from "@laji/client-core/daemon/socket";
import type { ConnectionState } from "@laji/client-core/shared/model";

import { effectiveDaemonPath, resolveSidecarLauncher } from "./sidecar";
import type { SidecarOptions } from "./sidecar";

/** Environment variable the daemon reads its model credential from (see Nerve-agent README "Run"). */
export const API_KEY_ENV = "LAJI_API_KEY";

/** Overrides how long a start attempt waits for the endpoint file plus a successful Ping. */
export const START_TIMEOUT_ENV = "NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS";
/**
 * Start timeout per platform. The daemon runs SQLite migrations and starts MCP
 * servers before it binds; on Windows the first start of a freshly installed,
 * unsigned binary also pays for Defender's on-access scan, which regularly
 * exceeds the CLI's own 10 s default (`[daemon].spawn_timeout_ms`).
 */
export const DEFAULT_START_TIMEOUT_MS = 10_000;
export const WINDOWS_START_TIMEOUT_MS = 30_000;
/** Below this a start attempt cannot succeed even on a warm machine; used to reject a malformed override. */
const MIN_START_TIMEOUT_MS = 1_000;

export interface EndpointPaths {
  /** `daemon.endpoint` (JSON: kind unix | tcp | pipe, address, token). */
  endpointFile: string;
  /** `daemon.sock` for daemons predating the endpoint file (Unix only). */
  legacySocketPath: string;
}

/**
 * Single place that decides where the daemon endpoint lives. Mirrors
 * `laji_core::config`:
 *
 *   runtime dir = `$XDG_RUNTIME_DIR/laji`
 *               | `<data dir>/run`
 *   data dir    = `$LAJI_DATA_DIR`
 *               | `%LOCALAPPDATA%\laji` (win32; `%USERPROFILE%\AppData\Local`
 *                 then `%TEMP%` when it is unset)
 *               | `~/.local/share/laji` (unix)
 *
 * so a Windows install finds `%LOCALAPPDATA%\laji\run\daemon.endpoint`,
 * the file the daemon writes after binding loopback TCP. `platform` and `home`
 * are parameters so the rules of the other platform stay testable.
 */
export function discoverEndpointPaths(
  env: NodeJS.ProcessEnv = process.env,
  endpointFileOverride = "",
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): EndpointPaths {
  return {
    endpointFile: resolveEndpointFilePath(endpointFileOverride, env, home, platform),
    legacySocketPath: resolveSocketPath("", env, home, platform),
  };
}

/** Start timeout: `NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS` when it holds a usable number, else the platform default. */
export function startTimeoutMs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, log?: Logger): number {
  const raw = env[START_TIMEOUT_ENV];
  const fallback = platform === "win32" ? WINDOWS_START_TIMEOUT_MS : DEFAULT_START_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_START_TIMEOUT_MS) {
    log?.warn(`ignoring ${START_TIMEOUT_ENV}=${raw}: expected a number of milliseconds >= ${MIN_START_TIMEOUT_MS}`);
    return fallback;
  }
  return Math.floor(parsed);
}

export interface DesktopDaemonOptions {
  protoRoot: string;
  sidecar: Omit<SidecarOptions, "configuredPath" | "log">;
  /** Read on every (re)configure so settings edits apply without restart. */
  settings: () => { daemonPath: string; autoStart: boolean };
  /** Environment variables for the daemon child (API keys per model). */
  spawnEnv: () => Record<string, string>;
  /** Called before connect / restart / ensureClient (e.g. start Cursor inference proxy). */
  beforeConnect?: () => Promise<void>;
  endpointFileOverride?: string;
  env?: NodeJS.ProcessEnv;
  /** Defaults to `process.platform`; set by tests and by the smoke harness. */
  platform?: NodeJS.Platform;
  log: Logger;
}

export class DesktopDaemon {
  readonly manager: DaemonManager;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  /** True once this process spawned the daemon (lifecycle entered `starting`); such a daemon is shut down on quit. */
  private owned = false;

  constructor(private readonly opts: DesktopDaemonOptions) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    this.manager = new DaemonManager(this.lifecycleConfig(), opts.log);
    this.manager.on("change", (state: ConnectionState) => {
      if (state.status === "starting") this.owned = true;
    });
  }

  get connection(): ConnectionState {
    return this.manager.connection;
  }

  get ownsDaemon(): boolean {
    return this.owned;
  }

  get endpointPaths(): EndpointPaths {
    return discoverEndpointPaths(this.env, this.opts.endpointFileOverride ?? "", this.platform);
  }

  /** Launcher that would be used to start the daemon (settings page / app info); null when no binary is found. */
  launcherDisplay(): string | null {
    const s = this.opts.settings();
    return (
      resolveSidecarLauncher({ ...this.opts.sidecar, configuredPath: s.daemonPath, env: this.env, platform: this.platform, log: this.opts.log })?.display ??
      null
    );
  }

  onChange(listener: (state: ConnectionState) => void): () => void {
    this.manager.on("change", listener);
    return () => {
      this.manager.off("change", listener);
    };
  }

  /** Re-read settings (daemon path / auto start) into the lifecycle. */
  reconfigure(): void {
    this.manager.updateConfig(this.lifecycleConfig());
  }

  ensureClient(): Promise<DaemonClient> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      return this.manager.ensureClient();
    });
  }

  probe(): Promise<boolean> {
    return this.manager.probe();
  }

  reconnect(): Promise<boolean> {
    return this.manager.reconnect();
  }

  restart(): Promise<void> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      return this.manager.restart();
    });
  }

  /**
   * On quit: stop the daemon only when this app started it. A daemon the user
   * started from a terminal (or that another client relies on) is left running.
   */
  async shutdownIfOwned(): Promise<void> {
    if (!this.owned) return;
    // Probe first: `ensureClient` would start a daemon when none is reachable,
    // which on quit would spawn one only to stop it again.
    if (!(await this.manager.probe())) {
      this.opts.log.info("daemon already gone; nothing to shut down");
      return;
    }
    try {
      const client = await this.manager.ensureClient();
      const res = await client.shutdown();
      if (res.active_runs > 0) {
        this.opts.log.warn(`daemon shutdown acknowledged with ${res.active_runs} active run(s)`);
      } else {
        this.opts.log.info("daemon shutdown acknowledged");
      }
    } catch (e) {
      this.opts.log.warn(`daemon shutdown skipped: ${describeError(e)}`);
    }
  }

  dispose(): void {
    this.manager.dispose();
  }

  private lifecycleConfig(): LifecycleConfig {
    const s = this.opts.settings();
    const paths = this.endpointPaths;
    const spawnEnv = this.opts.spawnEnv();
    return {
      endpointFile: paths.endpointFile,
      legacySocketPath: paths.legacySocketPath,
      protoRoot: this.opts.protoRoot,
      daemonPath: effectiveDaemonPath({ ...this.opts.sidecar, configuredPath: s.daemonPath, platform: this.platform }),
      extraBinaryDirs: [...this.opts.sidecar.devReleaseDirs],
      autoStart: s.autoStart,
      startTimeoutMs: startTimeoutMs(this.env, this.platform, this.opts.log),
      spawnEnv: Object.keys(spawnEnv).length > 0 ? spawnEnv : undefined,
    };
  }

  /**
   * The upstream lifecycle spawns the daemon with the inherited environment. Keys
   * live encrypted on disk (main/secrets.ts) and are exposed to the child only
   * for the duration of a start attempt.
   */
  private withDaemonEnv<T>(fn: () => Promise<T>): Promise<T> {
    const extra = this.opts.spawnEnv();
    return withInjectedEnv(this.env, extra, fn);
  }
}

/** Run `fn` with env vars from `extra` set unless already present; restored afterwards. */
export async function withInjectedEnv<T>(env: NodeJS.ProcessEnv, extra: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  const injectKeys: string[] = [];
  for (const [name, value] of Object.entries(extra)) {
    if (value === "") continue;
    if (env[name] !== undefined && env[name] !== "") continue;
    previous[name] = env[name];
    env[name] = value;
    injectKeys.push(name);
  }
  try {
    return await fn();
  } finally {
    for (const name of injectKeys) {
      const prev = previous[name];
      if (prev === undefined) delete env[name];
      else env[name] = prev;
    }
  }
}

/** @deprecated Use withInjectedEnv */
export async function withInjectedApiKey<T>(env: NodeJS.ProcessEnv, key: string | null, fn: () => Promise<T>): Promise<T> {
  const extra: Record<string, string> = {};
  if (key !== null && key !== "") extra[API_KEY_ENV] = key;
  return withInjectedEnv(env, extra, fn);
}
