// Load `laji_host` cdylib and start private in-process gRPC (same OS process as Electron).
// Falls back to null when the DLL is missing (dev without cargo build of laji-host).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type EmbeddedEndpointJson = {
  kind: string;
  addr: string;
  token: string;
  version: string;
};

export type InProcessHost = {
  endpoint: EmbeddedEndpointJson;
  stop(): void;
};

function hostLibraryName(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "laji_host.dll";
  if (platform === "darwin") return "liblaji_host.dylib";
  return "liblaji_host.so";
}

/** Candidate paths: resources/bin, next to electron, LAJI_HOST_LIB, cargo target. */
export function resolveHostLibrary(
  opts: {
    resourcesBinDir?: string | null;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const name = hostLibraryName(platform);
  const explicit = env.LAJI_HOST_LIB?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const candidates: string[] = [];
  if (opts.resourcesBinDir) candidates.push(path.join(opts.resourcesBinDir, name));
  candidates.push(path.join(process.cwd(), name));
  const cargoTarget = env.CARGO_TARGET_DIR?.trim();
  if (cargoTarget) {
    candidates.push(path.join(cargoTarget, "release", name));
    candidates.push(path.join(cargoTarget, "debug", name));
  }
  // Monorepo relative from packaged / dev mirrors.
  for (const rel of [
    path.join("target", "release", name),
    path.join("target", "debug", name),
    path.join("target", "x86_64-pc-windows-gnullvm", "release", name),
  ]) {
    candidates.push(path.resolve(process.cwd(), rel));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Start embedded host via koffi. Returns null if koffi or DLL unavailable.
 * Caller should fall back to private-child `laji serve` when null.
 */
export function tryStartInProcessHost(libPath: string, log?: { info(m: string): void; warn(m: string): void }): InProcessHost | null {
  let koffi: typeof import("koffi") | null = null;
  try {
    // Optional dependency — pack may omit koffi until rebuild ships DLL.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    koffi = require("koffi") as typeof import("koffi");
  } catch {
    log?.warn("koffi not available; in-process host disabled");
    return null;
  }
  try {
    const lib = koffi.load(libPath);
    const start = lib.func("laji_host_start", "int", []);
    const endpointJson = lib.func("laji_host_endpoint_json", "str", []);
    const stop = lib.func("laji_host_stop", "int", []);
    // string_free not needed: koffi copies `str` return into JS.
    const rc = start() as number;
    if (rc !== 0) {
      const hint =
        rc === -3
          ? "engine boot failed inside laji_host (config/MCP/DB); falling back to laji serve child"
          : rc === -2
            ? "tokio runtime failed to start"
            : "embedded host mutex error";
      log?.warn(`laji_host_start returned ${rc}: ${hint}`);
      return null;
    }
    const raw = endpointJson() as string;
    if (!raw) {
      log?.warn("laji_host_endpoint_json returned empty");
      stop();
      return null;
    }
    const endpoint = JSON.parse(raw) as EmbeddedEndpointJson;
    log?.info(`in-process host ready at ${endpoint.addr} (${endpoint.version})`);
    return {
      endpoint,
      stop: () => {
        stop();
      },
    };
  } catch (e) {
    log?.warn(`in-process host load failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Build a synthetic endpoint file path content for DaemonClient (tcp + token). */
export function embeddedEndpointForClient(ep: EmbeddedEndpointJson): {
  kind: "tcp";
  addr: string;
  token: string;
} {
  return { kind: "tcp", addr: ep.addr, token: ep.token };
}

export function tmpEndpointFilePath(pid: number = process.pid): string {
  return path.join(os.tmpdir(), `laji-engine-${pid}`, "laji", "daemon.endpoint");
}

export function writeEmbeddedEndpointFile(ep: EmbeddedEndpointJson, filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = JSON.stringify({
    version: 1,
    kind: "tcp",
    addr: ep.addr,
    token: ep.token,
    pid: process.pid,
    daemon_version: ep.version || "0.1.0",
    started_at_ms: Date.now(),
  });
  fs.writeFileSync(filePath, body, { encoding: "utf8", mode: 0o600 });
}
