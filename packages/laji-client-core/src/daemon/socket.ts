// Daemon endpoint discovery. Mirrors `laji_core::transport` / `config`:
//
//   runtime dir   = $XDG_RUNTIME_DIR/laji
//                 | <data dir>/run
//   data dir      = $LAJI_DATA_DIR
//                 | %LOCALAPPDATA%\laji            (win32)
//                 | ~/.local/share/laji            (unix)
//   endpoint file = <runtime dir>/daemon.endpoint          (JSON, see EndpointFile)
//   legacy socket = <runtime dir>/daemon.sock              (unix daemons predating the endpoint file)
//
// The daemon writes the endpoint file after binding; the extension never guesses a
// TCP port. The extension host runs where the daemon runs (extensionKind ui or
// workspace), so reading the host's environment here matches what the CLI resolves.

import * as fs from "node:fs";
import * as grpc from "@grpc/grpc-js";
import * as os from "node:os";
import * as path from "node:path";

export interface EndpointEnv {
  XDG_RUNTIME_DIR?: string;
  LAJI_DATA_DIR?: string;
  HOME?: string;
  LOCALAPPDATA?: string;
  USERPROFILE?: string;
  TEMP?: string;
}

export const ENDPOINT_FILE_NAME = "daemon.endpoint";
export const LEGACY_SOCKET_NAME = "daemon.sock";
/** Must match `laji_core::transport::ENDPOINT_FILE_VERSION`. */
export const ENDPOINT_FILE_VERSION = 1;
/** gRPC metadata key carrying `Bearer <token>` on TCP endpoints. */
export const AUTHORIZATION_HEADER = "authorization";

export type DaemonEndpoint =
  | { kind: "unix"; path: string }
  | { kind: "tcp"; addr: string; token: string }
  | { kind: "pipe"; name: string };

export interface EndpointFile {
  version: number;
  endpoint: DaemonEndpoint;
  pid: number;
  daemon_version: string;
  started_at_ms: number;
}

/**
 * Path flavour of the *target* platform. Equal to `path` in production (the
 * clients run where the daemon runs); passing an explicit `platform` lets the
 * rules of the other platform be resolved and tested from any host.
 */
function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

export function resolveDataDir(env: EndpointEnv = process.env, home = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  if (env.LAJI_DATA_DIR && env.LAJI_DATA_DIR !== "") {
    return env.LAJI_DATA_DIR;
  }
  const p = pathFor(platform);
  if (platform === "win32") {
    const local =
      env.LOCALAPPDATA && env.LOCALAPPDATA !== ""
        ? env.LOCALAPPDATA
        : env.USERPROFILE && env.USERPROFILE !== ""
          ? p.join(env.USERPROFILE, "AppData", "Local")
          : (env.TEMP ?? os.tmpdir());
    return p.join(local, "laji");
  }
  return p.join(env.HOME && env.HOME !== "" ? env.HOME : home, ".local", "share", "laji");
}

export function resolveRuntimeDir(env: EndpointEnv = process.env, home = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const p = pathFor(platform);
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR !== "") {
    return p.join(env.XDG_RUNTIME_DIR, "laji");
  }
  return p.join(resolveDataDir(env, home, platform), "run");
}

/** Endpoint file path: explicit override (setting `nerve.agent.endpointFile`) or `<runtime dir>/daemon.endpoint`. */
export function resolveEndpointFilePath(
  override: string | undefined,
  env: EndpointEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (override && override.trim() !== "") {
    return expandHome(override.trim(), home);
  }
  return pathFor(platform).join(resolveRuntimeDir(env, home, platform), ENDPOINT_FILE_NAME);
}

/** Legacy Unix socket path: explicit override (setting `nerve.agent.socketPath`) or `<runtime dir>/daemon.sock`. */
export function resolveSocketPath(
  override: string | undefined,
  env: EndpointEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (override && override.trim() !== "") {
    return expandHome(override.trim(), home);
  }
  return pathFor(platform).join(resolveRuntimeDir(env, home, platform), LEGACY_SOCKET_NAME);
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/** Parse endpoint file JSON; throws on malformed content or a version this build does not understand. */
export function parseEndpointFile(text: string): EndpointFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`malformed endpoint file: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("malformed endpoint file: not an object");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== ENDPOINT_FILE_VERSION) {
    throw new Error(`endpoint file version ${String(obj.version)} is not supported (expected ${ENDPOINT_FILE_VERSION})`);
  }
  let endpoint: DaemonEndpoint;
  switch (obj.kind) {
    case "unix":
      if (typeof obj.path !== "string" || obj.path === "") throw new Error("malformed endpoint file: unix endpoint without path");
      endpoint = { kind: "unix", path: obj.path };
      break;
    case "tcp":
      if (typeof obj.addr !== "string" || obj.addr === "") throw new Error("malformed endpoint file: tcp endpoint without addr");
      if (typeof obj.token !== "string" || obj.token === "") throw new Error("malformed endpoint file: tcp endpoint without token");
      endpoint = { kind: "tcp", addr: obj.addr, token: obj.token };
      break;
    case "pipe":
      if (typeof obj.name !== "string" || obj.name === "") throw new Error("malformed endpoint file: pipe endpoint without name");
      endpoint = { kind: "pipe", name: obj.name };
      break;
    default:
      throw new Error(`malformed endpoint file: unknown kind ${String(obj.kind)}`);
  }
  return {
    version: ENDPOINT_FILE_VERSION,
    endpoint,
    pid: typeof obj.pid === "number" ? obj.pid : 0,
    daemon_version: typeof obj.daemon_version === "string" ? obj.daemon_version : "",
    started_at_ms: typeof obj.started_at_ms === "number" ? obj.started_at_ms : 0,
  };
}

/** Read + parse the endpoint file; `null` when it does not exist. Other errors (unreadable, malformed) propagate. */
export function readEndpointFile(file: string): EndpointFile | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return parseEndpointFile(text);
}

export interface Discovered {
  endpoint: DaemonEndpoint;
  /** Endpoint file contents; `null` when falling back to a legacy socket. */
  file: EndpointFile | null;
}

/**
 * Same precedence as the CLI: endpoint file first; on non-Windows hosts fall back
 * to the legacy `daemon.sock` when it exists (older daemons wrote no endpoint file).
 * Returns `null` when neither exists. A malformed endpoint file throws so callers
 * can treat it as stale.
 */
export function discoverEndpoint(endpointFile: string, legacySocket: string, platform: NodeJS.Platform = process.platform): Discovered | null {
  const file = readEndpointFile(endpointFile);
  if (file) return { endpoint: file.endpoint, file };
  if (platform !== "win32" && fs.existsSync(legacySocket)) {
    return { endpoint: { kind: "unix", path: legacySocket }, file: null };
  }
  return null;
}

/** Human-readable address; never includes the token (same format as the daemon's `Endpoint::display`). */
export function endpointDisplay(ep: DaemonEndpoint): string {
  switch (ep.kind) {
    case "unix":
      return `unix:${ep.path}`;
    case "tcp":
      return `tcp://${ep.addr}`;
    case "pipe":
      return `pipe:${ep.name}`;
  }
}

/** Two endpoints are the same connection target (and credentials). */
export function sameEndpoint(a: DaemonEndpoint | null, b: DaemonEndpoint | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "unix":
      return a.path === (b as { path: string }).path;
    case "tcp":
      return a.addr === (b as { addr: string; token: string }).addr && a.token === (b as { token: string }).token;
    case "pipe":
      return a.name === (b as { name: string }).name;
  }
}

/**
 * grpc-js target string. A Unix socket and a Windows named pipe are both plain
 * stream addresses to grpc-js: the `unix:` scheme resolves to `net.connect(path)`
 * (see `resolver-uds`), and `net.connect` accepts `\\.\pipe\<name>` on Windows.
 * So a named-pipe endpoint is addressed by the same `unix:` form — verified
 * 2026-10-04 with an end-to-end RPC over `\\.\pipe\...` (grpc-js 1.14.4).
 *
 * A named pipe carries no token: access is granted by the pipe ACL, which only
 * the owning user can open, so pipe endpoints get no bearer interceptor.
 */
export function endpointTarget(ep: DaemonEndpoint): string {
  switch (ep.kind) {
    case "unix":
      return socketTarget(ep.path);
    case "tcp":
      return ep.addr;
    case "pipe":
      return socketTarget(ep.name);
  }
}

/** grpc-js target string for a Unix domain socket / Windows named pipe. */
export function socketTarget(socketPath: string): string {
  return `unix:${socketPath}`;
}

/** Client interceptor adding `authorization: Bearer <token>` to every call. */
export function bearerInterceptor(token: string): grpc.Interceptor {
  const value = `Bearer ${token}`;
  return (options, nextCall) =>
    new grpc.InterceptingCall(nextCall(options), {
      start(metadata, listener, next) {
        metadata.set(AUTHORIZATION_HEADER, value);
        next(metadata, listener);
      },
    });
}

/** Interceptors required for an endpoint: token injection for TCP, none otherwise. */
export function endpointInterceptors(ep: DaemonEndpoint): grpc.Interceptor[] {
  return ep.kind === "tcp" ? [bearerInterceptor(ep.token)] : [];
}
