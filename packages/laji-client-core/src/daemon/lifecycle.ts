// Daemon lifecycle: endpoint discovery, connection probing, auto-start, restart and reconnect.
//
// Liveness is decided by a successful `Ping`, never by the endpoint file / socket
// existing (a crashed daemon leaves them behind). The endpoint file is re-read
// whenever a client is (re)created: a TCP daemon gets a new port and token on every
// start, so a cached target is only valid for the daemon instance that wrote it.
// Starting goes through `laji daemon start` (spawns `laji serve` detached).

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { EventEmitter } from "node:events";

import type { ConnectionState } from "../shared/model";
import { DaemonClient } from "./client";
import type { ChannelState } from "./client";
import { mergeSpawnEnv } from "./env";
import { DaemonError, describeError, isChannelShutdown, isUnavailable } from "./errors";
import { resolveLauncher, spawnOptions, spawnStdio } from "./launcher";
import { preflightSidecarLauncher } from "./sidecar-preflight";
import { readSidecarBinaryVersion, versionsCompatible } from "./sidecar-version";
import { DEFAULT_RECONNECT_POLICY, reconnectDelayMs } from "./reconnect";
import type { ReconnectPolicy } from "./reconnect";
import { discoverEndpoint, endpointDisplay, sameEndpoint } from "./socket";
import type { DaemonEndpoint, Discovered } from "./socket";

/** Ping probe budget when deciding whether an endpoint file still refers to a live daemon. */
const STALE_PING_TIMEOUT_MS = 2_500;
/**
 * How many Ping attempts a TCP-live endpoint gets before its daemon is declared wedged.
 *
 * The verdict on a wedge is `taskkill /F`, which destroys every run in flight — the renderer then
 * reports `daemon unavailable: read ECONNRESET`. One 2.5 s timeout is not enough evidence for that:
 * a daemon busy with a checkpoint on a multi-GB `state.db`, or streaming a burst of `run_events`,
 * can miss the budget while being perfectly healthy. A dead one refuses instantly, so extra
 * attempts cost nothing in the case that matters.
 */
const STALE_PING_ATTEMPTS = 3;
/** Growing gap between those attempts (attempt n waits n × this). */
const STALE_PING_BACKOFF_MS = 400;

export interface LifecycleConfig {
  /** `daemon.endpoint` written by the daemon after binding (see socket.ts). */
  endpointFile: string;
  /** Unix socket path used when no endpoint file exists (daemons predating it). */
  legacySocketPath: string;
  protoRoot: string;
  /** User-provided binary path (CLI or daemon); empty = discover on PATH / `extraBinaryDirs`. */
  daemonPath: string;
  /** Directories searched after PATH when `daemonPath` is empty (workspace `target/release`). */
  extraBinaryDirs: string[];
  autoStart: boolean;
  /**
   * How long a start attempt waits for the endpoint file plus a successful Ping.
   * Omitted / non-positive = [`DEFAULT_START_TIMEOUT_MS`]. Hosts raise it where
   * the first start is slower (Windows: Defender scans a freshly installed exe).
   */
  startTimeoutMs?: number;
  /** Merged into the daemon child environment when the process is spawned. */
  spawnEnv?: Record<string, string>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

/** Matches the CLI default `[daemon].spawn_timeout_ms`; the daemon may run SQLite migrations and start MCP servers first. */
export const DEFAULT_START_TIMEOUT_MS = 10_000;
const START_POLL_MS = 150;
const SHUTDOWN_ENDPOINT_WAIT_MS = 5_000;
const SHUTDOWN_POLL_MS = 100;
const STALE_PROBE_TIMEOUT_MS = 1_000;

export class DaemonManager extends EventEmitter {
  private client: DaemonClient | null = null;
  private unwatch: (() => void) | null = null;
  private state: ConnectionState;
  private starting: Promise<void> | null = null;
  private reconnecting: Promise<boolean> | null = null;
  private recovering: Promise<boolean> | null = null;
  private disposed = false;

  constructor(
    private config: LifecycleConfig,
    private readonly log: Logger,
    private readonly reconnectPolicy: ReconnectPolicy = DEFAULT_RECONNECT_POLICY,
  ) {
    super();
    this.state = {
      status: "disconnected",
      version: null,
      socketPath: this.describeTarget(),
      detail: null,
      disconnectedSinceMs: Date.now(),
    };
  }

  get connection(): ConnectionState {
    return this.state;
  }

  updateConfig(config: LifecycleConfig): void {
    const targetChanged = config.endpointFile !== this.config.endpointFile || config.legacySocketPath !== this.config.legacySocketPath;
    this.config = config;
    if (targetChanged) {
      this.disposeClient();
      this.setState({
        status: "disconnected",
        version: null,
        socketPath: this.describeTarget(),
        detail: "endpoint path changed",
        disconnectedSinceMs: Date.now(),
      });
    }
  }

  /** Returns a connected client, starting the daemon if allowed. Throws `DaemonError` when unreachable. */
  async ensureClient(): Promise<DaemonClient> {
    const client = this.clientForCurrentEndpoint();
    if (client) {
      try {
        const pong = await client.ping();
        this.markConnected(pong.version);
        return client;
      } catch (e) {
        if (isChannelShutdown(e)) {
          this.log.warn("gRPC channel shut down during Ping; disposing client");
          this.disposeClient();
          this.setDisconnected("channel shut down");
        } else if (!isUnavailable(e) && !(e instanceof Error && /deadline/i.test(e.message))) {
          this.setDisconnected(describeError(e));
          throw new DaemonError(describeError(e), null, false);
        }
      }
    }
    if (!this.config.autoStart) {
      const msg = `daemon not reachable at ${this.describeTarget()} (auto start disabled)`;
      this.setDisconnected(msg);
      throw new DaemonError(msg, null, true);
    }
    await this.startDaemon();
    const started = this.clientForCurrentEndpoint();
    if (!started) {
      const msg = `daemon started but wrote no endpoint file at ${this.config.endpointFile}`;
      this.setDisconnected(msg);
      throw new DaemonError(msg, null, true);
    }
    return started;
  }

  /** Probe without starting; used by the status bar refresh. */
  async probe(): Promise<boolean> {
    const client = this.clientForCurrentEndpoint();
    if (!client) {
      this.setDisconnected(`no daemon endpoint at ${this.config.endpointFile}`);
      return false;
    }
    try {
      const pong = await client.ping();
      this.markConnected(pong.version);
      return true;
    } catch (e) {
      this.setDisconnected(describeError(e));
      return false;
    }
  }

  /**
   * Re-probe with backoff after the channel dropped. Resolves true once Ping
   * succeeds, false when the policy is exhausted. Concurrent callers share one
   * attempt sequence. Never spawns the daemon: a deliberate `daemon stop` must
   * not be undone by the editor.
   */
  reconnect(): Promise<boolean> {
    if (!this.reconnecting) {
      this.reconnecting = this.doReconnect().finally(() => {
        this.reconnecting = null;
      });
    }
    return this.reconnecting;
  }

  /**
   * User-facing recovery: probe/backoff reconnect first; when auto-start is on and
   * the engine process is gone, spawn a fresh engine (Cursor-style, no manual restart).
   * Concurrent callers share one recovery sequence.
   */
  recoverConnection(): Promise<boolean> {
    if (!this.recovering) {
      this.recovering = this.doRecoverConnection().finally(() => {
        this.recovering = null;
      });
    }
    return this.recovering;
  }

  /**
   * Unary RPC failed while the UI still showed "connected" (typical when Windows
   * Efficiency mode suspended engine: TCP accepts, gRPC hangs). Drop the cached
   * client and escalate to {@link recoverConnection} when auto-start is on.
   */
  handleTransportFailure(reason: string): Promise<boolean> {
    this.log.warn(`transport failure: ${reason}; disposing client`);
    this.disposeClient();
    this.setDisconnected(reason);
    if (!this.config.autoStart || this.disposed) return Promise.resolve(false);
    return this.recoverConnection();
  }

  /**
   * When a packaged sidecar version differs from the running daemon, restart once so
   * upgrades pick up the new sidecar without user action.
   */
  async ensureSidecarVersionFresh(): Promise<void> {
    const expected = await readSidecarBinaryVersion(
      this.config.daemonPath,
      this.config.extraBinaryDirs,
      process.env,
    );
    if (!expected) return;
    const live = this.state.version;
    if (!live || versionsCompatible(expected, live)) return;
    this.log.info(`sidecar version mismatch (bundled ${expected}, live ${live}); restarting daemon`);
    try {
      await this.restart();
    } catch (e) {
      this.log.warn(`sidecar version restart failed: ${describeError(e)}`);
    }
  }

  private async doRecoverConnection(): Promise<boolean> {
    this.setRecovering();
    if (await this.reconnect()) return true;
    if (!this.config.autoStart || this.disposed) return false;
    this.setState({
      status: "starting",
      version: null,
      socketPath: this.describeTarget(),
      detail: null,
      disconnectedSinceMs: null,
    });
    try {
      await this.ensureClient();
      return this.state.status === "connected";
    } catch (e) {
      this.log.warn(`recoverConnection ensureClient failed: ${describeError(e)}`);
      return false;
    }
  }

  /** Shutdown (if reachable) then start; resolves when Ping succeeds again. */
  async restart(): Promise<void> {
    const client = this.clientForCurrentEndpoint();
    if (client) {
      try {
        const res = await client.shutdown();
        if (res.active_runs > 0) {
          this.log.warn(`daemon shutdown acknowledged with ${res.active_runs} active run(s); they will be marked failed on restart`);
        }
        await this.waitForEndpointRemoval();
      } catch (e) {
        this.log.info(`shutdown RPC failed (${describeError(e)}); assuming daemon is down`);
      }
    }
    this.disposeClient();
    await this.startDaemon();
  }

  dispose(): void {
    this.disposed = true;
    this.disposeClient();
    this.removeAllListeners();
  }

  /** Currently discovered endpoint (no I/O beyond reading the endpoint file); `null` when the daemon left none. */
  private discover(): Discovered | null {
    try {
      return discoverEndpoint(this.config.endpointFile, this.config.legacySocketPath);
    } catch (e) {
      this.log.warn(`endpoint file ${this.config.endpointFile} unreadable: ${describeError(e)}`);
      return null;
    }
  }

  /**
   * Client bound to the endpoint currently on disk. Recreates the client when the
   * endpoint changed (new daemon instance → new port / token); returns `null` when
   * no endpoint exists.
   */
  private clientForCurrentEndpoint(): DaemonClient | null {
    const found = this.discover();
    if (!found) {
      this.disposeClient();
      return null;
    }
    if (this.client && !sameEndpoint(this.client.endpoint, found.endpoint)) {
      this.log.info(`daemon endpoint changed to ${endpointDisplay(found.endpoint)}; reconnecting`);
      this.disposeClient();
    }
    if (!this.client) {
      let client: DaemonClient;
      try {
        client = new DaemonClient(found.endpoint, this.config.protoRoot);
      } catch (e) {
        // An unusable endpoint (malformed file, or a transport this build cannot
        // construct). Surface the exact reason instead of a bare "disconnected".
        const msg = describeError(e);
        this.setDisconnected(msg);
        throw new DaemonError(msg, null, false);
      }
      this.client = client;
      this.unwatch = client.watchConnectivity((s) => this.onChannelState(client, s));
    }
    return this.client;
  }

  private disposeClient(): void {
    this.unwatch?.();
    this.unwatch = null;
    this.client?.close();
    this.client = null;
  }

  private describeTarget(): string {
    if (this.client) return this.client.display;
    const found = this.discover();
    return found ? endpointDisplay(found.endpoint) : this.config.endpointFile;
  }

  /**
   * grpc-js reports TRANSIENT_FAILURE when the daemon goes away under an
   * established channel. IDLE is not a loss (channels idle out after inactivity),
   * and CONNECTING/READY are handled by the next successful RPC.
   */
  private onChannelState(client: DaemonClient, s: ChannelState): void {
    if (this.client !== client || this.disposed) return;
    if (s === "shutdown") {
      this.log.warn("gRPC channel to daemon shut down; disposing client");
      this.disposeClient();
      this.setDisconnected("channel shut down");
      void this.recoverConnection();
      return;
    }
    if (s === "transient_failure" && this.state.status === "connected") {
      this.log.warn("gRPC channel to daemon entered TRANSIENT_FAILURE; recovering");
      void this.recoverConnection();
    }
  }

  private async doReconnect(): Promise<boolean> {
    const total = this.reconnectPolicy.maxAttempts;
    for (let attempt = 1; ; attempt += 1) {
      const delay = reconnectDelayMs(attempt, this.reconnectPolicy);
      if (delay === null) break;
      if (this.disposed) return false;
      this.setState({
        status: "connecting",
        version: null,
        socketPath: this.describeTarget(),
        detail: null,
        disconnectedSinceMs: null,
      });
      await sleep(delay);
      if (this.disposed) return false;
      try {
        // Re-discover each attempt: a daemon restarted from the terminal listens on a new port.
        const client = this.clientForCurrentEndpoint();
        if (!client) throw new Error("daemon endpoint file missing");
        const pong = await client.ping();
        this.markConnected(pong.version);
        this.log.info(`reconnected to daemon ${pong.version} after ${attempt} attempt(s)`);
        return true;
      } catch (e) {
        this.log.info(`reconnect attempt ${attempt}/${total} failed: ${describeError(e)}`);
      }
    }
    this.setDisconnected(`connection lost; ${total} reconnect attempts failed`);
    return false;
  }

  private markConnected(version: string): void {
    this.setState({
      status: "connected",
      version,
      socketPath: this.describeTarget(),
      detail: null,
      disconnectedSinceMs: null,
    });
  }

  private setRecovering(): void {
    this.setState({
      status: "connecting",
      version: null,
      socketPath: this.describeTarget(),
      detail: null,
      disconnectedSinceMs: null,
    });
  }

  private setDisconnected(detail: string): void {
    const disconnectedSinceMs =
      this.state.status === "disconnected" ? (this.state.disconnectedSinceMs ?? Date.now()) : Date.now();
    this.setState({
      status: "disconnected",
      version: null,
      socketPath: this.describeTarget(),
      detail,
      disconnectedSinceMs,
    });
  }

  private setState(next: ConnectionState): void {
    const normalized: ConnectionState = {
      ...next,
      disconnectedSinceMs:
        next.status === "disconnected"
          ? (next.disconnectedSinceMs ?? this.state.disconnectedSinceMs ?? Date.now())
          : null,
    };
    const changed =
      normalized.status !== this.state.status ||
      normalized.version !== this.state.version ||
      normalized.detail !== this.state.detail ||
      normalized.socketPath !== this.state.socketPath ||
      normalized.disconnectedSinceMs !== this.state.disconnectedSinceMs;
    this.state = normalized;
    if (changed) this.emit("change", normalized);
  }

  private startDaemon(): Promise<void> {
    if (!this.starting) {
      this.starting = this.doStart().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async doStart(): Promise<void> {
    const launcher = resolveLauncher(this.config.daemonPath, process.env, this.config.extraBinaryDirs);
    if (!launcher) {
      const msg =
        "cannot find `laji` on PATH or in the workspace `target/release`; set `nerve.agent.daemonPath` or start the engine manually";
      this.setDisconnected(msg);
      throw new DaemonError(msg, null, false);
    }
    const preflight = preflightSidecarLauncher(launcher.command);
    if (!preflight.ok) {
      this.log.error(`sidecar preflight failed: ${preflight.detail}`);
      this.setDisconnected(`${preflight.code}: ${preflight.detail}`);
      throw new DaemonError(`${preflight.code}: ${preflight.detail}`, null, false);
    }
    await removeStaleEndpoint(
      this.config.endpointFile,
      this.config.legacySocketPath,
      this.log,
      this.config.protoRoot,
    );
    this.disposeClient();

    const existing = this.discover();
    const waitForExisting =
      existing !== null && (await probeDaemonAlive(existing, this.config.protoRoot));
    if (waitForExisting) {
      this.setState({
        status: "starting",
        version: null,
        socketPath: this.describeTarget(),
        detail: null,
        disconnectedSinceMs: null,
      });
      this.log.info(
        `daemon endpoint present at ${endpointDisplay(existing.endpoint)}; waiting for Ping without spawning another process`,
      );
    } else {
      this.setState({
        status: "starting",
        version: null,
        socketPath: this.describeTarget(),
        detail: null,
        disconnectedSinceMs: null,
      });
      this.log.info(`starting daemon: ${launcher.display}`);
      try {
        // Case-insensitive merge: on Windows `spawnEnv.PATH` must replace the
        // inherited `Path` rather than sit beside it, or the child loses the real
        // search path (see ./env.ts).
        const baseEnv = mergeSpawnEnv(process.env, this.config.spawnEnv);
        const spawnDir = path.dirname(launcher.command);
        const child = spawn(launcher.command, launcher.args, {
          ...spawnOptions(),
          stdio: spawnStdio(this.config.endpointFile),
          env: baseEnv,
          cwd: spawnDir,
        });
        child.on("error", (err) => this.log.error(`daemon launcher error: ${err.message}`));
        if (child.pid !== undefined) {
          this.log.info(`daemon launcher pid ${child.pid} (cwd ${spawnDir})`);
        }
        child.unref();
      } catch (e) {
        const msg = `failed to spawn ${launcher.display}: ${describeError(e)}`;
        this.setDisconnected(msg);
        throw new DaemonError(msg, null, false);
      }
    }

    const timeoutMs = this.startTimeout();
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown = null;
    while (Date.now() < deadline) {
      await sleep(START_POLL_MS);
      try {
        const client = this.clientForCurrentEndpoint();
        if (!client) {
          lastErr = new Error("endpoint file not written yet");
          continue;
        }
        const pong = await client.ping();
        this.markConnected(pong.version);
        this.log.info(`daemon ${pong.version} reachable at ${pong.socket_path}`);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    const msg = `daemon did not become reachable within ${timeoutMs / 1000}s (${describeError(lastErr)})`;
    this.setDisconnected(msg);
    throw new DaemonError(msg, null, true);
  }

  private startTimeout(): number {
    const configured = this.config.startTimeoutMs;
    return configured !== undefined && configured > 0 ? configured : DEFAULT_START_TIMEOUT_MS;
  }

  private async waitForEndpointRemoval(): Promise<void> {
    const deadline = Date.now() + SHUTDOWN_ENDPOINT_WAIT_MS;
    while (Date.now() < deadline) {
      if (!fs.existsSync(this.config.endpointFile) && !fs.existsSync(this.config.legacySocketPath)) return;
      await sleep(SHUTDOWN_POLL_MS);
    }
    this.log.warn(`daemon acknowledged shutdown but endpoint still present after ${SHUTDOWN_ENDPOINT_WAIT_MS / 1000}s`);
  }
}

/**
 * True when the daemon answers Ping, not merely when the port accepts TCP.
 * Suspended or wedged engine on Windows can leave the port open without handling gRPC.
 */
export async function probeDaemonAlive(
  found: Discovered,
  protoRoot: string,
  timeoutMs = STALE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (found.endpoint.kind === "pipe") {
    // No named-pipe client in the extension; treat as live to avoid deleting a working daemon's file.
    return true;
  }
  if (!(await probeEndpoint(found.endpoint, timeoutMs))) return false;
  let client: DaemonClient | null = null;
  try {
    client = new DaemonClient(found.endpoint, protoRoot);
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}

/** Raw connect probe (no gRPC); resolves true when something accepts the connection. */
export function probeEndpoint(ep: DaemonEndpoint, timeoutMs = STALE_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (ep.kind === "pipe") {
    // No named-pipe client in the extension; treat as live to avoid deleting a working daemon's file.
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let sock: net.Socket;
    if (ep.kind === "unix") {
      sock = net.createConnection(ep.path);
    } else {
      const { host, port } = splitHostPort(ep.addr);
      sock = net.createConnection({ host, port });
    }
    const done = (v: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(v);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    // A connection that hangs without refusing is treated as live: deleting a slow daemon's endpoint would orphan it.
    sock.setTimeout(timeoutMs, () => done(true));
  });
}

/**
 * Decide whether a TCP-live endpoint's daemon is *wedged* rather than merely slow.
 *
 * Returns true only when every attempt stays mute. `sleepFn` is injectable so tests do not wait.
 */
export async function confirmDaemonWedged(
  probe: () => Promise<boolean>,
  attempts = STALE_PING_ATTEMPTS,
  backoffMs = STALE_PING_BACKOFF_MS,
  sleepFn: (ms: number) => Promise<void> = sleep,
): Promise<boolean> {
  const total = Math.max(1, attempts);
  for (let attempt = 1; attempt <= total; attempt += 1) {
    if (await probe()) return false;
    if (attempt < total) await sleepFn(backoffMs * attempt);
  }
  return true;
}

/** `127.0.0.1:53211` / `[::1]:53211` → host + port. */
export function splitHostPort(addr: string): { host: string; port: number } {
  const i = addr.lastIndexOf(":");
  if (i < 0) throw new Error(`invalid tcp endpoint address ${addr}`);
  let host = addr.slice(0, i);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const port = Number(addr.slice(i + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`invalid tcp endpoint port in ${addr}`);
  return { host, port };
}

/**
 * An endpoint file (or legacy socket) with no listener blocks the daemon's bind /
 * misleads clients. Remove it when nothing listens, or when TCP accepts but Ping
 * fails (suspended / wedged daemon). When `protoRoot` is omitted, only the raw
 * connect probe runs (tests and callers without gRPC context).
 */
export async function removeStaleEndpoint(
  endpointFile: string,
  legacySocket: string,
  log: Logger,
  protoRoot?: string,
): Promise<void> {
  let found: Discovered | null;
  try {
    found = discoverEndpoint(endpointFile, legacySocket);
  } catch (e) {
    log.warn(`removing malformed endpoint file ${endpointFile}: ${describeError(e)}`);
    unlinkQuiet(endpointFile, log);
    return;
  }
  if (!found) return;
  const tcpLive = await probeEndpoint(found.endpoint, STALE_PING_TIMEOUT_MS);
  if (!tcpLive) {
    if (found.file) unlinkQuiet(endpointFile, log);
    if (found.endpoint.kind === "unix") unlinkQuiet(found.endpoint.path, log);
    log.info(`removed stale endpoint ${endpointDisplay(found.endpoint)} (no listener)`);
    return;
  }
  const live = found;
  if (protoRoot) {
    const startedAt = Date.now();
    // A mute endpoint is not condemned on the first miss: see `confirmDaemonWedged`.
    const wedged = await confirmDaemonWedged(() => probeDaemonAlive(live, protoRoot, STALE_PING_TIMEOUT_MS));
    if (wedged) {
      const pid = live.file?.pid ?? 0;
      const waited = Date.now() - startedAt;
      if (pid > 0) {
        log.warn(
          `daemon at ${endpointDisplay(live.endpoint)} accepts TCP but not Ping (pid ${pid}, ${STALE_PING_ATTEMPTS} attempts in ${waited}ms); terminating and removing endpoint`,
        );
        terminateDaemonProcess(pid, log);
      } else {
        log.warn(
          `daemon at ${endpointDisplay(live.endpoint)} accepts TCP but not Ping (${STALE_PING_ATTEMPTS} attempts in ${waited}ms); removing endpoint`,
        );
      }
      if (live.file) unlinkQuiet(endpointFile, log);
      if (live.endpoint.kind === "unix") unlinkQuiet(live.endpoint.path, log);
      return;
    }
  }
  log.info(`daemon at ${endpointDisplay(found.endpoint)} is alive; not removing its endpoint`);
}

/** Best-effort kill when an endpoint file points at a wedged daemon process. */
function terminateDaemonProcess(pid: number, log: Logger): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const child = spawn("taskkill", ["/PID", String(pid), "/F"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      log.info(`requested taskkill for stale daemon pid ${pid}`);
    } catch (e) {
      log.warn(`taskkill pid ${pid} failed: ${describeError(e)}`);
    }
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    log.info(`sent SIGTERM to stale daemon pid ${pid}`);
  } catch (e) {
    log.warn(`kill pid ${pid} failed: ${describeError(e)}`);
  }
}

function unlinkQuiet(p: string, log: Logger): void {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`could not remove ${p}: ${describeError(e)}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
