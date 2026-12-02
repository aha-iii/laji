// Daemon integration for the desktop app: endpoint discovery, sidecar lookup,
// lifecycle (start / reconnect / restart via the upstream `DaemonManager`),
// credential injection for the child process and shutdown of a daemon this app
// started. Electron-free so the smoke harness and tests can drive it.
//
// Endpoint discovery is confined to `discoverEndpointPaths` below: the transport
// (Unix socket, loopback TCP with a bearer token, named pipe) is fully described
// by the two paths it returns, so a transport change only touches this function.
//
// Harness Phase A: Desktop owns a **private** engine runtime dir
// (`%TEMP%/laji-engine-<pid>/laji/daemon.endpoint`) so Code / stray CLI cannot
// attach to a shared global endpoint. Opt out with `LAJI_SHARED_ENGINE=1`.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DaemonManager, removeStaleEndpoint } from "@laji/client-core/daemon/lifecycle";
import type { LifecycleConfig, Logger } from "@laji/client-core/daemon/lifecycle";
import type { DaemonClient } from "@laji/client-core/daemon/client";
import { DaemonError, describeError } from "@laji/client-core/daemon/errors";
import { readEndpointFile, resolveEndpointFilePath, resolveSocketPath } from "@laji/client-core/daemon/socket";
import type { ConnectionState } from "@laji/client-core/shared/model";

import { removeRuntimeDir, stopDaemonProcess, takeStaleOwnEndpoint } from "./engine-sweep";
import type { StaleEngineProcess } from "./engine-sweep";
import { devResourcesBinDir, effectiveDaemonPath, resolveSidecarLauncher } from "./sidecar";
import type { SidecarOptions } from "./sidecar";
import {
  resolveHostLibrary,
  tryStartInProcessHost,
  writeEmbeddedEndpointFile,
  type InProcessHost,
} from "./in-process-host";

/** Environment variable the daemon reads its model credential from (see Nerve-agent README "Run"). */
export const API_KEY_ENV = "LAJI_API_KEY";

/** When set to `1`/`true`, use the shared `%LOCALAPPDATA%\laji\run` endpoint (legacy multi-client). */
export const SHARED_ENGINE_ENV = "LAJI_SHARED_ENGINE";

/** Overrides how long a start attempt waits for the endpoint file plus a successful Ping. */
export const START_TIMEOUT_ENV = "NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS";
/**
 * Start timeout per platform. The daemon runs SQLite migrations and starts MCP
 * servers before it binds; on Windows the first start of a freshly installed,
 * unsigned binary also pays for Defender's on-access scan, which regularly
 * exceeds the CLI's own 10 s default (`[daemon].spawn_timeout_ms`).
 */
export const DEFAULT_START_TIMEOUT_MS = 10_000;
/** Unpackaged Windows (non-dev): fail fast on splash when spawn is broken. */
export const WINDOWS_START_TIMEOUT_MS = 30_000;
/** Packaged Windows installs: Defender cold-scan on unsigned sidecars often exceeds 30 s. */
export const PACKAGED_WINDOWS_START_TIMEOUT_MS = 90_000;
/**
 * Dev mirror (`NERVE_DEV_ROOT` / `LAJI_DEV_REPO`): MCP + migrations + cold sidecar may run long.
 *
 * 5 分钟太久：`recoverConnection` 在此等待期间 UI 没有任何进展（重连次数不前进），
 * 用户看到的是“卡死”。超时是**一次尝试**的上限，超时后立即重试比干等更快拿到
 * 新引擎（日志实测：第一次 spawn 等满 5 分钟后，第二次 spawn 才 bind）。
 */
export const DEV_WINDOWS_START_TIMEOUT_MS = 120_000;
/** Below this a start attempt cannot succeed even on a warm machine; used to reject a malformed override. */
const MIN_START_TIMEOUT_MS = 1_000;

export interface EndpointPaths {
  /** `daemon.endpoint` (JSON: kind unix | tcp | pipe, address, token). */
  endpointFile: string;
  /** `daemon.sock` for daemons predating the endpoint file (Unix only). */
  legacySocketPath: string;
}

/**
 * Private runtime root for this Agent process (`XDG_RUNTIME_DIR`).
 * Daemon writes `laji/daemon.endpoint` under this directory.
 */
export function allocatePrivateEngineRuntimeDir(
  pid: number = process.pid,
  tmp: string = os.tmpdir(),
): string {
  const root = path.join(tmp, `laji-engine-${pid}`);
  fs.mkdirSync(path.join(root, "laji"), { recursive: true });
  return root;
}

/**
 * Stable, discoverable endpoint path (`%LOCALAPPDATA%\laji\run\daemon.endpoint`
 * on Windows) — **independent of any private per-pid runtime dir**.
 *
 * Why it exists: in private-engine mode the desktop pins its daemon to
 * `%TEMP%/laji-engine-<pid>/laji/daemon.endpoint`, which no other process (Laji
 * Code, CLI) can locate and which is deleted/re-keyed the moment the pid changes.
 * The desktop *publishes* the live daemon endpoint to this shared path on every
 * (re)connect, giving external clients a stable file to re-read after a daemon
 * restart. This is the same rule Jupyter (`jupyter_runtime_dir()`), Bazel
 * (`$OUTPUT_BASE/server`) and PipeWire (`$XDG_RUNTIME_DIR/<name>`) follow:
 * discovery info lives in a per-user *stable* location, never a per-instance one.
 *
 * The private runtime dir is injected into `this.env` as `XDG_RUNTIME_DIR`, so
 * it is dropped here to force resolution to `<data dir>/run`.
 */
export function sharedEndpointFilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const clean: NodeJS.ProcessEnv = { ...env };
  delete clean.XDG_RUNTIME_DIR;
  return discoverEndpointPaths(clean, "", platform).endpointFile;
}

/** True unless `LAJI_SHARED_ENGINE=1` (or true/yes). */
export function usePrivateEngine(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[SHARED_ENGINE_ENV] ?? "").trim().toLowerCase();
  return !(v === "1" || v === "true" || v === "yes");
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

function isDevMirrorEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.NERVE_DEV_ROOT?.trim() || env.LAJI_DEV_REPO?.trim());
}

/** Start timeout: `NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS` when set, else platform / dev defaults. */
export function startTimeoutMs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, log?: Logger): number {
  const raw = env[START_TIMEOUT_ENV];
  let fallback = platform === "win32" ? WINDOWS_START_TIMEOUT_MS : DEFAULT_START_TIMEOUT_MS;
  if (platform === "win32" && isDevMirrorEnv(env)) {
    fallback = DEV_WINDOWS_START_TIMEOUT_MS;
  }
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
  /** `apps/laji-agent` root; used to re-resolve dev sidecars on each connect. */
  appRoot?: string;
  /** When false, `devResourcesBinDir` is refreshed before spawn (sidecars may sync after app start). */
  packaged?: boolean;
  sidecar: Omit<SidecarOptions, "configuredPath" | "log">;
  /** Override lifecycle start timeout (ms); omitted = platform default via env / OS. */
  startTimeoutMs?: number;
  /** Read on every (re)configure so settings edits apply without restart. */
  settings: () => { daemonPath: string; autoStart: boolean };
  /** Environment variables for the daemon child (API keys per model). */
  spawnEnv: () => Record<string, string>;
  /** Called before connect / restart / ensureClient (e.g. refresh sidecars or local backends). */
  beforeConnect?: () => Promise<void>;
  endpointFileOverride?: string;
  env?: NodeJS.ProcessEnv;
  /** Defaults to `process.platform`; set by tests and by the smoke harness. */
  platform?: NodeJS.Platform;
  /**
   * When true (default when `LAJI_SHARED_ENGINE` is unset), pin endpoint discovery
   * and child spawn to a private `XDG_RUNTIME_DIR` under `%TEMP%/laji-engine-<pid>`.
   */
  privateEngine?: boolean;
  /**
   * Prefer loading `laji_host` cdylib (true single process). Default: packaged builds,
   * or `LAJI_IN_PROCESS=1`. Falls back to private-child `laji serve` when DLL/koffi missing.
   */
  inProcess?: boolean;
  log: Logger;
}

export interface ShutdownIfOwnedOptions {
  /** When set, skip Shutdown if the callback reports another client (e.g. Laji Code) is still running. */
  retainIf?: () => Promise<boolean>;
  retainReason?: string;
}

export class DesktopDaemon {
  readonly manager: DaemonManager;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  /** True once this process spawned the daemon (lifecycle entered `starting`); such a daemon is shut down on quit. */
  private owned = false;
  /** Private runtime root when `privateEngine` is on; also injected as `XDG_RUNTIME_DIR`. */
  readonly privateRuntimeDir: string | null;
  /**
   * Daemon a *recycled* pid left behind in our own runtime dir (Windows reuses
   * pids and `%TEMP%` survives reboots). Its endpoint is discarded in the
   * constructor so this instance can never adopt a stale engine; the process is
   * handed to `sweepOrphanEngines` at startup.
   */
  private staleOwnEngine: StaleEngineProcess | null = null;
  /** In-process cdylib host (true single process); null = child `laji serve`. */
  private inProcessHost: InProcessHost | null = null;
  /** True when this app owns an embedded host (survives brief null during reload). */
  private inProcessEngine = false;

  constructor(private readonly opts: DesktopDaemonOptions) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    const wantPrivate = opts.privateEngine ?? usePrivateEngine(this.env);
    if (wantPrivate) {
      this.privateRuntimeDir = allocatePrivateEngineRuntimeDir(process.pid);
      this.env.XDG_RUNTIME_DIR = this.privateRuntimeDir;
      // The dir is keyed by our pid: anything already in it belongs to an earlier
      // process. Discard that endpoint before anything can discover it, or the
      // instance would attach to a stale engine (stale config / environment).
      this.staleOwnEngine = takeStaleOwnEndpoint(this.privateRuntimeDir, opts.log);
      opts.log.info(`private engine runtime: ${this.privateRuntimeDir}`);
    } else {
      this.privateRuntimeDir = null;
      opts.log.info("shared engine mode (LAJI_SHARED_ENGINE); using global runtime dir");
    }

    const wantInProcess =
      opts.inProcess ??
      (this.env.LAJI_IN_PROCESS === "1" || this.env.LAJI_IN_PROCESS === "true");
    if (wantInProcess) {
      const lib = resolveHostLibrary({
        resourcesBinDir: opts.sidecar.resourcesBinDir,
        env: this.env,
        platform: this.platform,
      });
      if (lib) {
        const host = tryStartInProcessHost(lib, opts.log);
        if (host) {
          this.inProcessHost = host;
          this.inProcessEngine = true;
          this.owned = true;
          const epFile = this.endpointPaths.endpointFile;
          writeEmbeddedEndpointFile(host.endpoint, epFile);
          this.publishSharedEndpoint();
          opts.log.info(`in-process host endpoint file: ${epFile}`);
        }
      } else {
        opts.log.info("laji_host library not found; using private-child laji serve");
      }
    }

    this.manager = new DaemonManager(this.lifecycleConfig(), opts.log);
    this.manager.on("change", (state: ConnectionState) => {
      if (state.status === "starting") this.owned = true;
      // Daemon (re)bound a new endpoint: republish it so external clients re-read
      // the live address instead of caching the one from a previous generation.
      if (state.status === "connected") this.publishSharedEndpoint();
    });
  }

  get inProcess(): boolean {
    return this.inProcessEngine;
  }

  get connection(): ConnectionState {
    return this.manager.connection;
  }

  get ownsDaemon(): boolean {
    return this.owned;
  }

  get privateEngine(): boolean {
    return this.privateRuntimeDir !== null;
  }

  /** Stale daemon found in our own runtime dir at construction; see {@link staleOwnEngine}. */
  get staleOwnEngineLeftover(): StaleEngineProcess | null {
    return this.staleOwnEngine;
  }

  get endpointPaths(): EndpointPaths {
    return discoverEndpointPaths(this.env, this.opts.endpointFileOverride ?? "", this.platform);
  }

  /**
   * Mirror the live daemon endpoint into the shared, discoverable path so external
   * clients (Laji Code, CLI) can find a daemon that is otherwise hidden in our
   * private runtime dir. Best effort: a failure only costs discoverability, never
   * this instance's own connection. Called whenever a (re)connect lands, so the
   * published file always names the daemon that is currently listening.
   */
  publishSharedEndpoint(): void {
    const src = this.endpointPaths.endpointFile;
    const dst = sharedEndpointFilePath(this.env, this.platform);
    if (src === dst) return; // shared-engine mode already writes the discoverable path
    let text: string;
    try {
      text = fs.readFileSync(src, "utf8");
    } catch (e) {
      // ENOENT just means the daemon has not written its endpoint yet.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.opts.log.warn(`cannot publish endpoint: reading ${src} failed (${describeError(e)})`);
      }
      return;
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, text, { encoding: "utf8", mode: 0o600 });
      this.publishedEndpointText = text;
    } catch (e) {
      this.opts.log.warn(`cannot publish endpoint to ${dst}: ${describeError(e)}`);
    }
  }

  /** Last text this process published to the shared endpoint path; null when it never did. */
  private publishedEndpointText: string | null = null;

  /**
   * Drop the published endpoint on a graceful quit. The daemon this process owns is being
   * stopped, so the published address is now dead — leaving it would hand the next reader a
   * stale port. Only removes the file when it still holds exactly what *we* published, so a
   * concurrently-live instance (which would have overwritten it) is never unpublished.
   *
   * Distinct from the daemon's own private endpoint file, which the daemon deletes itself.
   */
  unpublishSharedEndpoint(): void {
    const dst = sharedEndpointFilePath(this.env, this.platform);
    if (dst === this.endpointPaths.endpointFile) return; // shared-engine mode owns the path
    if (this.publishedEndpointText === null) return;
    let current: string;
    try {
      current = fs.readFileSync(dst, "utf8");
    } catch {
      return;
    }
    if (current !== this.publishedEndpointText) return;
    try {
      fs.rmSync(dst, { force: true });
    } catch (e) {
      this.opts.log.warn(`cannot remove published endpoint ${dst}: ${describeError(e)}`);
    }
  }

  /** Launcher that would be used to start the daemon (settings page / app info); null when no binary is found. */
  launcherDisplay(): string | null {
    const s = this.opts.settings();
    return (
      resolveSidecarLauncher({
        ...this.sidecarForLifecycle(),
        configuredPath: s.daemonPath,
        env: this.env,
        platform: this.platform,
        log: this.opts.log,
      })?.display ?? null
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
      return this.ensureClientOrRestartInProcess();
    });
  }

  probe(): Promise<boolean> {
    return this.manager.probe();
  }

  reconnect(): Promise<boolean> {
    return this.manager.reconnect();
  }

  /** Reconnect with auto-start escalation when the engine process is gone. */
  recoverConnection(): Promise<boolean> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      if (await this.manager.recoverConnection()) return true;
      // In-process cdylib: lifecycle autoStart stays off (no child spawn); restart embedded host instead.
      if (this.inProcess) return this.restartInProcessHost();
      return false;
    });
  }

  /** Drop stale gRPC client after a hung RPC and restart engine when auto-start is on. */
  handleTransportFailure(reason: string): Promise<boolean> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      if (this.inProcess) {
        this.opts.log.warn(`transport failure: ${reason}; restarting in-process engine`);
        return this.restartInProcessHost();
      }
      return this.manager.handleTransportFailure(reason);
    });
  }

  /** Restart engine when the bundled sidecar version differs from the live daemon. */
  ensureSidecarVersionFresh(): Promise<void> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      return this.manager.ensureSidecarVersionFresh();
    });
  }

  restart(): Promise<void> {
    this.reconfigure();
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      if (this.inProcess) {
        const ok = await this.restartInProcessHost();
        if (!ok) throw new DaemonError("in-process engine restart failed", null, true);
        return;
      }
      return this.manager.restart();
    });
  }

  /** Hot-reload config.toml into a running engine (model router + MCP). */
  reloadLocalConfig() {
    return this.withDaemonEnv(async () => {
      await this.opts.beforeConnect?.();
      const client = await this.manager.ensureClient();
      return client.reloadLocalConfig();
    });
  }

  /**
   * On quit: stop the daemon only when this app started it. A daemon the user
   * started from a terminal (or that another client relies on) is left running.
   * Private-engine mode always shuts down the owned child (Code attaches via
   * injected `LAJI_ENDPOINT_FILE` and is checked via `retainIf`).
   */
  async shutdownIfOwned(opts?: ShutdownIfOwnedOptions): Promise<void> {
    if (this.inProcessHost) {
      if (opts?.retainIf) {
        try {
          if (await opts.retainIf()) {
            this.opts.log.info(opts.retainReason ?? "leaving in-process host for other clients");
            this.owned = false;
            return;
          }
        } catch (e) {
          this.opts.log.warn(`daemon retain check failed: ${describeError(e)}; proceeding with shutdown`);
        }
      }
      this.opts.log.info("stopping in-process host");
      this.inProcessHost.stop();
      this.inProcessHost = null;
      this.owned = false;
      this.dropEmptyRuntimeDir();
      return;
    }
    if (!this.owned) {
      this.dropEmptyRuntimeDir();
      return;
    }
    if (opts?.retainIf) {
      try {
        if (await opts.retainIf()) {
          this.opts.log.info(
            opts.retainReason ?? "leaving shared daemon running for other clients",
          );
          this.owned = false;
          return;
        }
      } catch (e) {
        this.opts.log.warn(`daemon retain check failed: ${describeError(e)}; proceeding with shutdown`);
      }
    }
    // Probe first: `ensureClient` would start a daemon when none is reachable,
    // which on quit would spawn one only to stop it again.
    if (!(await this.manager.probe())) {
      this.opts.log.info("daemon already gone; nothing to shut down");
      this.dropEmptyRuntimeDir();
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
    await this.reapPrivateRuntime();
  }

  /** PID the daemon wrote into our endpoint file; 0 when it is missing or unreadable. */
  private endpointPid(): number {
    try {
      return readEndpointFile(this.endpointPaths.endpointFile)?.pid ?? 0;
    } catch (e) {
      this.opts.log.warn(`endpoint file unreadable: ${describeError(e)}`);
      return 0;
    }
  }

  /**
   * Private engine: our runtime dir is keyed by our pid, so once this process
   * exits nothing can reach its daemon again. The graceful RPC above normally
   * takes it down (and the daemon deletes its own endpoint); when it did not —
   * wedged engine, transport failure — kill it and drop the directory. Anything
   * left here becomes one of the unreachable `laji-engine-*` leftovers that
   * `engine-sweep.ts` exists to clean up.
   */
  private async reapPrivateRuntime(): Promise<void> {
    const dir = this.privateRuntimeDir;
    if (!dir) return;
    if (!(await this.manager.probe())) {
      this.dropEmptyRuntimeDir();
      return;
    }
    const pid = this.endpointPid();
    if (pid > 0) {
      const stopped = await stopDaemonProcess(pid, { log: this.opts.log });
      if (stopped === "left-running") {
        this.opts.log.warn(`keeping engine runtime ${dir}: daemon pid ${pid} is still running`);
        return;
      }
    } else {
      this.opts.log.warn(`keeping engine runtime ${dir}: daemon is reachable but its pid is unknown`);
      return;
    }
    removeRuntimeDir(dir, this.opts.log);
  }

  /**
   * Drop the private runtime dir when it holds no endpoint file, i.e. when there
   * is provably nothing to preserve. Never touches a dir that still has one: a
   * Laji Code workbench may be attached to it.
   */
  private dropEmptyRuntimeDir(): void {
    const dir = this.privateRuntimeDir;
    if (!dir) return;
    if (fs.existsSync(this.endpointPaths.endpointFile)) return;
    removeRuntimeDir(dir, this.opts.log);
  }

  dispose(): void {
    this.manager.dispose();
  }

  /** Ping or start; when in-process host wedged/panicked, reload cdylib once and retry. */
  private async ensureClientOrRestartInProcess(): Promise<DaemonClient> {
    try {
      return await this.manager.ensureClient();
    } catch (first) {
      if (!this.inProcess || !this.opts.settings().autoStart) throw first;
      this.opts.log.warn(`ensureClient failed (${describeError(first)}); restarting in-process engine`);
      const ok = await this.restartInProcessHost();
      if (!ok) throw first;
      return this.manager.ensureClient();
    }
  }

  /**
   * Stop and reload `laji_host` when Ping fails but the Electron shell is still alive.
   * Used by recover/restart paths; child-process mode uses lifecycle spawn instead.
   */
  private async restartInProcessHost(): Promise<boolean> {
    const s = this.opts.settings();
    if (!s.autoStart) {
      this.opts.log.info("in-process engine restart skipped (auto-start disabled in settings)");
      return false;
    }
    // A slow first connect looks exactly like a dead engine. Probe once more before
    // tearing the host down: stopping it aborts every in-flight run ("Channel closed
    // before call started") and forces a fresh 20 MB dylib load on a main thread that
    // may still be busy.
    if (await this.manager.probe()) {
      this.opts.log.info("in-process engine still reachable; skipping restart");
      this.inProcessEngine = true;
      return true;
    }
    this.opts.log.info("restarting in-process engine");
    if (this.inProcessHost) {
      try {
        this.inProcessHost.stop();
      } catch (e) {
        this.opts.log.warn(`in-process host stop failed: ${describeError(e)}`);
      }
      this.inProcessHost = null;
    }
    const paths = this.endpointPaths;
    await removeStaleEndpoint(paths.endpointFile, paths.legacySocketPath, this.opts.log, this.opts.protoRoot);
    try {
      fs.unlinkSync(paths.endpointFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.opts.log.warn(`could not remove endpoint ${paths.endpointFile}: ${describeError(e)}`);
      }
    }
    const lib = resolveHostLibrary({
      resourcesBinDir: this.opts.sidecar.resourcesBinDir,
      env: this.env,
      platform: this.platform,
    });
    if (!lib) {
      this.opts.log.warn("laji_host library not found; cannot restart in-process engine");
      return false;
    }
    const host = tryStartInProcessHost(lib, this.opts.log);
    if (!host) {
      this.opts.log.warn("in-process host start failed after restart");
      return false;
    }
    this.inProcessHost = host;
    this.inProcessEngine = true;
    this.owned = true;
    writeEmbeddedEndpointFile(host.endpoint, paths.endpointFile);
    this.publishSharedEndpoint();
    this.manager.updateConfig(this.lifecycleConfig());
    const ok = await this.manager.probe();
    if (ok) this.opts.log.info(`in-process engine restored at ${paths.endpointFile}`);
    return ok;
  }

  /** Dev sidecars may land after Electron starts (robocopy / cross build); re-resolve each connect. */
  private sidecarForLifecycle(): Omit<SidecarOptions, "configuredPath" | "log"> {
    const base = this.opts.sidecar;
    if (this.opts.packaged || !this.opts.appRoot?.trim()) return base;
    const fresh = devResourcesBinDir(this.opts.appRoot, this.env, this.platform);
    if (fresh && fresh !== base.resourcesBinDir) {
      this.opts.log.info(`dev sidecar bin: ${fresh}`);
    }
    return { ...base, resourcesBinDir: fresh ?? base.resourcesBinDir };
  }

  private lifecycleConfig(): LifecycleConfig {
    const s = this.opts.settings();
    const sidecar = this.sidecarForLifecycle();
    const paths = this.endpointPaths;
    const spawnEnv = { ...this.opts.spawnEnv() };
    if (this.privateRuntimeDir) {
      spawnEnv.XDG_RUNTIME_DIR = this.privateRuntimeDir;
    }
    const daemonPath = effectiveDaemonPath({ ...sidecar, configuredPath: s.daemonPath, platform: this.platform });
    if (!this.opts.packaged && daemonPath) {
      this.opts.log.info(`engine launcher: ${daemonPath} daemon start`);
    }
    return {
      endpointFile: paths.endpointFile,
      legacySocketPath: paths.legacySocketPath,
      protoRoot: this.opts.protoRoot,
      daemonPath,
      extraBinaryDirs: [...sidecar.devReleaseDirs],
      autoStart: this.inProcessEngine ? false : s.autoStart,
      startTimeoutMs: this.opts.startTimeoutMs ?? startTimeoutMs(this.env, this.platform, this.opts.log),
      spawnEnv: Object.keys(spawnEnv).length > 0 ? spawnEnv : undefined,
    };
  }

  /**
   * The upstream lifecycle spawns the daemon with the inherited environment. Keys
   * live encrypted on disk (main/secrets.ts) and are exposed to the child only
   * for the duration of a start attempt.
   */
  private withDaemonEnv<T>(fn: () => Promise<T>): Promise<T> {
    const extra = { ...this.opts.spawnEnv() };
    if (this.privateRuntimeDir) {
      extra.XDG_RUNTIME_DIR = this.privateRuntimeDir;
    }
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

/** Inject `LAJI_API_KEY` for the duration of `fn` unless already set (operator env wins). */
export function withInjectedApiKey<T>(
  env: NodeJS.ProcessEnv,
  apiKey: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!apiKey || apiKey.trim() === "") return fn();
  return withInjectedEnv(env, { [API_KEY_ENV]: apiKey.trim() }, fn);
}
