import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { describeError, GrpcCode, isChannelShutdown, isDaemonTransportFailure } from "../src/daemon/errors";
import {
  AUTHORIZATION_HEADER,
  bearerInterceptor,
  discoverEndpoint,
  ENDPOINT_FILE_VERSION,
  endpointDisplay,
  endpointInterceptors,
  endpointTarget,
  parseEndpointFile,
  readEndpointFile,
  resolveDataDir,
  resolveEndpointFilePath,
  resolveSocketPath,
  sameEndpoint,
  socketTarget,
} from "../src/daemon/socket";

const TOKEN = "a".repeat(64);
const tcpFile = JSON.stringify({
  version: ENDPOINT_FILE_VERSION,
  kind: "tcp",
  addr: "127.0.0.1:53211",
  token: TOKEN,
  pid: 4242,
  daemon_version: "0.1.0",
  started_at_ms: 1_725_000_000_000,
});

describe("path resolution", () => {
  it("mirrors the daemon's precedence for the endpoint file: override > XDG_RUNTIME_DIR > LAJI_DATA_DIR > platform default", () => {
    expect(resolveEndpointFilePath("/tmp/custom.endpoint", { XDG_RUNTIME_DIR: "/run/user/1" }, "/home/u", "linux")).toBe("/tmp/custom.endpoint");
    expect(resolveEndpointFilePath("", { XDG_RUNTIME_DIR: "/run/user/1" }, "/home/u", "linux")).toBe("/run/user/1/laji/daemon.endpoint");
    expect(resolveEndpointFilePath(undefined, { LAJI_DATA_DIR: "/data" }, "/home/u", "linux")).toBe(path.join("/data", "run", "daemon.endpoint"));
    expect(resolveEndpointFilePath(undefined, {}, "/home/u", "linux")).toBe(path.join("/home/u", ".local", "share", "laji", "run", "daemon.endpoint"));
    expect(resolveEndpointFilePath("~/e.json", {}, "/home/u", "linux")).toBe(path.join("/home/u", "e.json"));
  });

  // Windows paths are built with the win32 path flavour regardless of the host
  // running the test, so a Linux CI resolves the same string the app does on Windows.
  it("uses %LOCALAPPDATA% on win32 and never falls back to HOME there", () => {
    expect(resolveDataDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", HOME: "/should/not/be/used" }, "/home/u", "win32")).toBe(
      "C:\\Users\\u\\AppData\\Local\\laji",
    );
    expect(resolveDataDir({ USERPROFILE: "C:\\Users\\u" }, "/home/u", "win32")).toBe("C:\\Users\\u\\AppData\\Local\\laji");
    expect(resolveDataDir({ LAJI_DATA_DIR: "D:\\nerve" }, "/home/u", "win32")).toBe("D:\\nerve");
    expect(resolveEndpointFilePath("", { LOCALAPPDATA: "C:\\L" }, "/home/u", "win32")).toBe("C:\\L\\laji\\run\\daemon.endpoint");
    expect(resolveSocketPath("", { LAJI_DATA_DIR: "D:\\nerve" }, "/home/u", "win32")).toBe("D:\\nerve\\run\\daemon.sock");
  });

  it("keeps the legacy socket path resolution", () => {
    expect(resolveSocketPath("/tmp/custom.sock", { XDG_RUNTIME_DIR: "/run/user/1" }, "/home/u", "linux")).toBe("/tmp/custom.sock");
    expect(resolveSocketPath("", { XDG_RUNTIME_DIR: "/run/user/1" }, "/home/u", "linux")).toBe("/run/user/1/laji/daemon.sock");
    expect(resolveSocketPath(undefined, { LAJI_DATA_DIR: "/data" }, "/home/u", "linux")).toBe(path.join("/data", "run", "daemon.sock"));
    expect(resolveSocketPath(undefined, {}, "/home/u", "linux")).toBe(path.join("/home/u", ".local", "share", "laji", "run", "daemon.sock"));
    expect(resolveSocketPath("~/s.sock", {}, "/home/u", "linux")).toBe(path.join("/home/u", "s.sock"));
  });

  it("builds a grpc-js unix target", () => {
    expect(socketTarget("/run/x.sock")).toBe("unix:/run/x.sock");
  });
});

describe("parseEndpointFile", () => {
  it("parses the daemon's tcp / unix / pipe formats", () => {
    const tcp = parseEndpointFile(tcpFile);
    expect(tcp.endpoint).toEqual({ kind: "tcp", addr: "127.0.0.1:53211", token: TOKEN });
    expect(tcp.pid).toBe(4242);
    expect(tcp.daemon_version).toBe("0.1.0");
    expect(tcp.started_at_ms).toBe(1_725_000_000_000);

    const unix = parseEndpointFile(JSON.stringify({ version: 1, kind: "unix", path: "/run/u/daemon.sock", pid: 1, daemon_version: "x", started_at_ms: 0 }));
    expect(unix.endpoint).toEqual({ kind: "unix", path: "/run/u/daemon.sock" });

    const pipe = parseEndpointFile(JSON.stringify({ version: 1, kind: "pipe", name: "\\\\.\\pipe\\laji-abc", pid: 1, daemon_version: "x", started_at_ms: 0 }));
    expect(pipe.endpoint).toEqual({ kind: "pipe", name: "\\\\.\\pipe\\laji-abc" });
  });

  it("rejects malformed content, unknown kinds, missing tokens and other versions", () => {
    expect(() => parseEndpointFile("{not json")).toThrow(/malformed/);
    expect(() => parseEndpointFile("[]")).toThrow(/malformed/);
    expect(() => parseEndpointFile(JSON.stringify({ version: 99, kind: "tcp", addr: "127.0.0.1:1", token: "t" }))).toThrow(/version 99/);
    expect(() => parseEndpointFile(JSON.stringify({ version: 1, kind: "udp", addr: "x" }))).toThrow(/unknown kind/);
    expect(() => parseEndpointFile(JSON.stringify({ version: 1, kind: "tcp", addr: "127.0.0.1:1" }))).toThrow(/without token/);
    expect(() => parseEndpointFile(JSON.stringify({ version: 1, kind: "unix" }))).toThrow(/without path/);
  });
});

describe("endpoint helpers", () => {
  it("renders addresses without the token and builds grpc-js targets", () => {
    const tcp = { kind: "tcp", addr: "127.0.0.1:53211", token: TOKEN } as const;
    expect(endpointDisplay(tcp)).toBe("tcp://127.0.0.1:53211");
    expect(endpointDisplay(tcp)).not.toContain(TOKEN);
    expect(endpointTarget(tcp)).toBe("127.0.0.1:53211");
    expect(endpointDisplay({ kind: "unix", path: "/x.sock" })).toBe("unix:/x.sock");
    expect(endpointTarget({ kind: "unix", path: "/x.sock" })).toBe("unix:/x.sock");
    expect(endpointDisplay({ kind: "pipe", name: "\\\\.\\pipe\\n" })).toBe("pipe:\\\\.\\pipe\\n");
    // A named pipe is addressed through grpc-js' `unix:` scheme; `net.connect`
    // handles `\\.\pipe\<name>` natively on Windows.
    expect(endpointTarget({ kind: "pipe", name: "\\\\.\\pipe\\n" })).toBe("unix:\\\\.\\pipe\\n");
  });

  it("compares endpoints including the token", () => {
    const a = { kind: "tcp", addr: "127.0.0.1:1", token: "t1" } as const;
    expect(sameEndpoint(a, { ...a })).toBe(true);
    expect(sameEndpoint(a, { ...a, token: "t2" })).toBe(false);
    expect(sameEndpoint(a, { ...a, addr: "127.0.0.1:2" })).toBe(false);
    expect(sameEndpoint(a, { kind: "unix", path: "/x" })).toBe(false);
    expect(sameEndpoint({ kind: "unix", path: "/x" }, { kind: "unix", path: "/x" })).toBe(true);
    expect(sameEndpoint(null, null)).toBe(true);
    expect(sameEndpoint(a, null)).toBe(false);
  });

  it("adds `authorization: Bearer <token>` for tcp endpoints only", () => {
    expect(endpointInterceptors({ kind: "unix", path: "/x" })).toHaveLength(0);
    expect(endpointInterceptors({ kind: "pipe", name: "p" })).toHaveLength(0);
    const [interceptor] = endpointInterceptors({ kind: "tcp", addr: "127.0.0.1:1", token: TOKEN });
    expect(interceptor).toBeTypeOf("function");

    type NextCall = Parameters<grpc.Interceptor>[1];
    const seen: grpc.Metadata[] = [];
    const fakeNext: ReturnType<NextCall> = {
      start: (metadata: grpc.Metadata) => {
        seen.push(metadata);
      },
      sendMessage: () => undefined,
      sendMessageWithContext: () => undefined,
      startRead: () => undefined,
      halfClose: () => undefined,
      cancelWithStatus: () => undefined,
      getPeer: () => "fake",
      getAuthContext: () => ({}),
    };
    const call = bearerInterceptor(TOKEN)({ method_definition: undefined as never } as grpc.InterceptorOptions, () => fakeNext);
    call.start(new grpc.Metadata(), {});
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get(AUTHORIZATION_HEADER)).toEqual([`Bearer ${TOKEN}`]);
  });
});

describe("discoverEndpoint", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-endpoint-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("prefers the endpoint file, falls back to a legacy socket on unix only, and reports nothing otherwise", () => {
    const file = path.join(tmp, "daemon.endpoint");
    const sock = path.join(tmp, "daemon.sock");
    expect(discoverEndpoint(file, sock, "linux")).toBeNull();
    expect(readEndpointFile(file)).toBeNull();

    fs.writeFileSync(sock, "");
    expect(discoverEndpoint(file, sock, "linux")).toEqual({ endpoint: { kind: "unix", path: sock }, file: null });
    expect(discoverEndpoint(file, sock, "win32")).toBeNull();

    fs.writeFileSync(file, tcpFile);
    const found = discoverEndpoint(file, sock, "linux");
    expect(found?.endpoint).toEqual({ kind: "tcp", addr: "127.0.0.1:53211", token: TOKEN });
    expect(found?.file?.pid).toBe(4242);
    expect(discoverEndpoint(file, sock, "win32")?.endpoint.kind).toBe("tcp");
  });

  it("throws on a malformed endpoint file so callers can treat it as stale", () => {
    const file = path.join(tmp, "daemon.endpoint");
    fs.writeFileSync(file, "garbage");
    expect(() => discoverEndpoint(file, path.join(tmp, "none.sock"), "linux")).toThrow(/malformed/);
  });
});

describe("isChannelShutdown", () => {
  it("detects grpc-js closed channel errors", () => {
    expect(isChannelShutdown(new Error("Channel has been shut down"))).toBe(true);
    expect(isChannelShutdown(new Error("other"))).toBe(false);
    expect(isDaemonTransportFailure({ code: GrpcCode.UNAVAILABLE })).toBe(true);
    expect(isDaemonTransportFailure(new Error("Channel has been shut down"))).toBe(true);
  });
});

describe("describeError", () => {
  it("maps gRPC codes to actionable text", () => {
    expect(describeError({ code: GrpcCode.UNAVAILABLE, details: "No connection established" })).toMatch(/daemon unavailable.*laji daemon start/);
    expect(describeError({ code: GrpcCode.NOT_FOUND, details: "no pending approval" })).toBe("not found: no pending approval");
    expect(describeError({ code: GrpcCode.FAILED_PRECONDITION, message: "9 FAILED_PRECONDITION: parent run not terminal" })).toBe(
      "cannot continue: parent run not terminal",
    );
    expect(describeError(new Error("plain"))).toBe("plain");
    expect(describeError("str")).toBe("str");
  });
});
