import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import {
  ENGINE_DIR_PREFIX,
  stopDaemonProcess,
  sweepOrphanEngines,
  takeStaleOwnEndpoint,
} from "../src/main/engine-sweep";

function quietLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}
const quiet = quietLog();

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "laji-sweep-"));
}

/** Build `<root>/laji-engine-<ownerPid>/laji/daemon.endpoint`. */
function makeEngineDir(root: string, ownerPid: number, daemonPid: number, addr: string): string {
  const dir = path.join(root, `${ENGINE_DIR_PREFIX}${ownerPid}`);
  fs.mkdirSync(path.join(dir, "laji"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "laji", "daemon.endpoint"),
    JSON.stringify({
      version: 1,
      kind: "tcp",
      addr,
      token: "secret-token",
      pid: daemonPid,
      daemon_version: "0.1.0",
      started_at_ms: 1,
    }),
    "utf8",
  );
  return dir;
}

/** A TCP listener so the raw endpoint probe sees something alive. */
async function listen(): Promise<{ port: number; close(): Promise<void> }> {
  const server = net.createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("sweepOrphanEngines", () => {
  it("reclaims a dir whose owner is gone and whose daemon is already dead", async () => {
    const root = tempRoot();
    // Port 1 is not listening: the raw probe fails, so nothing needs killing.
    const dir = makeEngineDir(root, 4242, 9001, "127.0.0.1:1");

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      isAlive: () => false,
    });

    expect(report.scanned).toBe(1);
    expect(report.reclaimed).toHaveLength(1);
    expect(report.reclaimed[0]).toMatchObject({
      ownerPid: 4242,
      daemonPid: 9001,
      stopped: "already-gone",
      removed: true,
    });
    expect(fs.existsSync(dir)).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("leaves a dir alone while its owner process is alive", async () => {
    const root = tempRoot();
    const dir = makeEngineDir(root, 4242, 9001, "127.0.0.1:1");

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      isAlive: (pid) => pid === 4242,
      processStartMs: async () => null,
    });

    expect(report.reclaimed).toHaveLength(0);
    expect(report.kept).toEqual([`${ENGINE_DIR_PREFIX}4242 (owner 4242 alive)`]);
    expect(fs.existsSync(dir)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reclaims a dir pinned by a recycled pid (owner started after the dir was made)", async () => {
    const root = tempRoot();
    const dir = makeEngineDir(root, 4242, 9001, "127.0.0.1:1");

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      isAlive: (pid) => pid === 4242,
      processStartMs: async () => Date.now() + 120_000,
    });

    expect(report.reclaimed).toHaveLength(1);
    expect(fs.existsSync(dir)).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a dir when the live owner started before it (genuine owner)", async () => {
    const root = tempRoot();
    const dir = makeEngineDir(root, 4242, 9001, "127.0.0.1:1");

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      isAlive: (pid) => pid === 4242,
      processStartMs: async () => Date.now() - 5_000,
    });

    expect(report.reclaimed).toHaveLength(0);
    expect(report.kept).toEqual([`${ENGINE_DIR_PREFIX}4242 (owner 4242 alive)`]);
    expect(fs.existsSync(dir)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never touches its own runtime dir or freshly created ones", async () => {
    const root = tempRoot();
    const own = makeEngineDir(root, 777, 9001, "127.0.0.1:1");
    const young = makeEngineDir(root, 888, 9002, "127.0.0.1:1");

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 777,
      minAgeMs: 60_000,
      isAlive: () => false,
    });

    expect(report.reclaimed).toHaveLength(0);
    expect(report.kept).toEqual([
      `${ENGINE_DIR_PREFIX}777 (own runtime dir)`,
      `${ENGINE_DIR_PREFIX}888 (younger than 60000ms)`,
    ]);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(young)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("prefers the graceful shutdown RPC over killing", async () => {
    const root = tempRoot();
    const server = await listen();
    const dir = makeEngineDir(root, 4242, 9001, `127.0.0.1:${server.port}`);
    let alive = true;
    const stopGracefully = vi.fn(async () => {
      alive = false;
      return true;
    });
    const terminate = vi.fn();

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      protoRoot: "/tmp/proto",
      isAlive: (pid) => pid === 9001 && alive,
      stopGracefully,
      terminate,
    });

    expect(stopGracefully).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: expect.objectContaining({ addr: `127.0.0.1:${server.port}` }) }),
      "/tmp/proto",
    );
    expect(terminate).not.toHaveBeenCalled();
    expect(report.reclaimed[0]).toMatchObject({ daemonPid: 9001, stopped: "graceful", removed: true });
    expect(fs.existsSync(dir)).toBe(false);
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("force-kills only after the image check confirms a laji engine", async () => {
    const root = tempRoot();
    const server = await listen();
    const dir = makeEngineDir(root, 4242, 9001, `127.0.0.1:${server.port}`);
    let alive = true;
    const terminate = vi.fn(() => {
      alive = false;
    });

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      protoRoot: "/tmp/proto",
      isAlive: (pid) => pid === 9001 && alive,
      stopGracefully: async () => false,
      imageName: async () => "laji.exe",
      terminate,
    });

    expect(terminate).toHaveBeenCalledWith(9001);
    expect(report.reclaimed[0]).toMatchObject({ daemonPid: 9001, stopped: "killed", removed: true });
    expect(fs.existsSync(dir)).toBe(false);
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses to kill a recycled pid and keeps the dir for a later sweep", async () => {
    const root = tempRoot();
    const server = await listen();
    const dir = makeEngineDir(root, 4242, 9001, `127.0.0.1:${server.port}`);
    const terminate = vi.fn();

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      protoRoot: "/tmp/proto",
      isAlive: (pid) => pid === 9001,
      stopGracefully: async () => false,
      imageName: async () => "notepad.exe",
      terminate,
    });

    expect(terminate).not.toHaveBeenCalled();
    expect(report.reclaimed).toHaveLength(0);
    expect(report.failed[0]).toContain("left-running");
    expect(fs.existsSync(dir)).toBe(true);
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stops an extra daemon that has no reclaimable directory left", async () => {
    const root = tempRoot();
    let alive = true;
    const terminate = vi.fn(() => {
      alive = false;
    });

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      alsoStop: [{ pid: 9001, label: `${ENGINE_DIR_PREFIX}777 (recycled pid)` }],
      isAlive: (pid) => pid === 9001 && alive,
      imageName: async () => "laji",
      terminate,
    });

    expect(terminate).toHaveBeenCalledWith(9001);
    expect(report.failed).toHaveLength(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ignores directories that are not engine runtime roots", async () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, "laji-engine-nope"));
    fs.mkdirSync(path.join(root, "laji-priv-something"));

    const report = await sweepOrphanEngines({
      log: quiet,
      tmpDir: root,
      selfPid: 1,
      minAgeMs: 0,
      isAlive: () => false,
    });

    expect(report.scanned).toBe(0);
    expect(fs.existsSync(path.join(root, "laji-engine-nope"))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("stopDaemonProcess", () => {
  it("does nothing when the process is already gone", async () => {
    const terminate = vi.fn();
    const stopped = await stopDaemonProcess(9001, { log: quiet, terminate }, () => false);
    expect(stopped).toBe("already-gone");
    expect(terminate).not.toHaveBeenCalled();
  });

  it("refuses a pid whose image cannot be confirmed", async () => {
    const terminate = vi.fn();
    const stopped = await stopDaemonProcess(
      9001,
      { log: quiet, imageName: async () => null, terminate },
      () => true,
    );
    expect(stopped).toBe("left-running");
    expect(terminate).not.toHaveBeenCalled();
  });
});

describe("takeStaleOwnEndpoint", () => {
  it("discards the endpoint a previous process with our pid left behind", () => {
    const root = tempRoot();
    const engineDir = makeEngineDir(root, 777, 9001, "127.0.0.1:1");
    const log = quietLog();

    const stale = takeStaleOwnEndpoint(engineDir, log);

    expect(stale).toEqual({ pid: 9001, label: `${ENGINE_DIR_PREFIX}777 (recycled pid)` });
    expect(fs.existsSync(path.join(engineDir, "laji", "daemon.endpoint"))).toBe(false);
    expect(fs.existsSync(engineDir)).toBe(true);
    expect(log.warn).toHaveBeenCalled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports nothing when the runtime dir is clean", () => {
    const root = tempRoot();
    const engineDir = path.join(root, `${ENGINE_DIR_PREFIX}777`);
    fs.mkdirSync(path.join(engineDir, "laji"), { recursive: true });
    expect(takeStaleOwnEndpoint(engineDir, quiet)).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
