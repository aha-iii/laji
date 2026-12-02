import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { describeError, GrpcCode } from "../src/daemon/errors";
import { confirmDaemonWedged, probeEndpoint, removeStaleEndpoint, splitHostPort } from "../src/daemon/lifecycle";
import type { Logger } from "../src/daemon/lifecycle";
import { ENDPOINT_FILE_VERSION } from "../src/daemon/socket";

function listen(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as net.AddressInfo).port });
    });
  });
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function endpointJson(addr: string): string {
  return JSON.stringify({ version: ENDPOINT_FILE_VERSION, kind: "tcp", addr, token: "t".repeat(64), pid: 1, daemon_version: "test", started_at_ms: 0 });
}

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("splitHostPort", () => {
  it("handles IPv4 and bracketed IPv6 literals", () => {
    expect(splitHostPort("127.0.0.1:53211")).toEqual({ host: "127.0.0.1", port: 53211 });
    expect(splitHostPort("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
    expect(() => splitHostPort("nohost")).toThrow(/invalid/);
    expect(() => splitHostPort("127.0.0.1:0")).toThrow(/port/);
    expect(() => splitHostPort("127.0.0.1:99999")).toThrow(/port/);
  });
});

describe("probeEndpoint", () => {
  it("reports a live tcp listener, a refused port, and treats pipes as live", async () => {
    const { server, port } = await listen();
    const addr = `127.0.0.1:${port}`;
    expect(await probeEndpoint({ kind: "tcp", addr, token: "x" })).toBe(true);
    await close(server);
    expect(await probeEndpoint({ kind: "tcp", addr, token: "x" })).toBe(false);
    expect(await probeEndpoint({ kind: "pipe", name: "\\\\.\\pipe\\x" })).toBe(true);
  });
});

describe("removeStaleEndpoint", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-stale-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("removes the endpoint file only when nothing listens", async () => {
    const file = path.join(tmp, "daemon.endpoint");
    const sock = path.join(tmp, "daemon.sock");

    const { server, port } = await listen();
    fs.writeFileSync(file, endpointJson(`127.0.0.1:${port}`));
    await removeStaleEndpoint(file, sock, quiet);
    expect(fs.existsSync(file)).toBe(true);

    await close(server);
    await removeStaleEndpoint(file, sock, quiet);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("removes a malformed endpoint file and a legacy socket with no listener", async () => {
    const file = path.join(tmp, "daemon.endpoint");
    const sock = path.join(tmp, "daemon.sock");
    const warnings: string[] = [];
    const log: Logger = { ...quiet, warn: (m) => warnings.push(m) };

    fs.writeFileSync(file, "garbage");
    await removeStaleEndpoint(file, sock, log);
    expect(fs.existsSync(file)).toBe(false);
    expect(warnings.join("\n")).toMatch(/malformed/);

    if (process.platform !== "win32") {
      fs.writeFileSync(sock, "");
      await removeStaleEndpoint(file, sock, quiet);
      expect(fs.existsSync(sock)).toBe(false);
    }
  });

  it("is a no-op when neither file exists", async () => {
    await removeStaleEndpoint(path.join(tmp, "none.endpoint"), path.join(tmp, "none.sock"), quiet);
  });
});

describe("confirmDaemonWedged", () => {
  const instant = async () => undefined;

  it("never condemns a daemon that answers on a later attempt", async () => {
    const answers = [false, false, true];
    let calls = 0;
    const wedged = await confirmDaemonWedged(async () => answers[calls++] ?? true, 3, 1, instant);

    expect(wedged).toBe(false);
    expect(calls).toBe(3);
  });

  it("asks exactly once when the daemon answers immediately", async () => {
    let calls = 0;
    const wedged = await confirmDaemonWedged(async () => {
      calls += 1;
      return true;
    }, 3, 1, instant);

    expect(wedged).toBe(false);
    expect(calls).toBe(1);
  });

  it("condemns an endpoint that stays mute for every attempt", async () => {
    let calls = 0;
    const gaps: number[] = [];
    const wedged = await confirmDaemonWedged(
      async () => {
        calls += 1;
        return false;
      },
      3,
      10,
      async (ms) => {
        gaps.push(ms);
      },
    );

    expect(wedged).toBe(true);
    expect(calls).toBe(3);
    // 逐步拉长间隔：给「忙着的 daemon」留出恢复窗口，而不是一次超时就杀。
    expect(gaps).toEqual([10, 20]);
  });
});

describe("describeError for token failures", () => {
  it("explains UNAUTHENTICATED as a stale endpoint file", () => {
    expect(describeError({ code: GrpcCode.UNAUTHENTICATED, details: "invalid authorization token" })).toMatch(/rejected the connection token.*restart the daemon/);
  });
});
