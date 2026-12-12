// Endpoint discovery is the single place the desktop app resolves the daemon
// transport (see src/main/daemon.ts); these tests pin the precedence so a change
// in the upstream transport layer surfaces here first.

import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { ENDPOINT_FILE_NAME, LEGACY_SOCKET_NAME } from "@laji/client-core/daemon/socket";

import { contentSecurityPolicy } from "../src/main/csp";

import {
  DEFAULT_START_TIMEOUT_MS,
  DEV_WINDOWS_START_TIMEOUT_MS,
  START_TIMEOUT_ENV,
  WINDOWS_START_TIMEOUT_MS,
  discoverEndpointPaths,
  sharedEndpointFilePath,
  startTimeoutMs,
} from "../src/main/daemon";

describe("discoverEndpointPaths", () => {
  it("prefers XDG_RUNTIME_DIR", () => {
    const paths = discoverEndpointPaths({ XDG_RUNTIME_DIR: "/run/user/1000" });
    expect(paths.endpointFile).toBe(path.join("/run/user/1000", "laji", ENDPOINT_FILE_NAME));
    expect(paths.legacySocketPath).toBe(path.join("/run/user/1000", "laji", LEGACY_SOCKET_NAME));
  });

  it("uses %LOCALAPPDATA%\\laji\\run on Windows, where the daemon listens on loopback TCP", () => {
    const paths = discoverEndpointPaths({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "", "win32");
    expect(paths.endpointFile).toBe(path.win32.join("C:\\Users\\u\\AppData\\Local", "laji", "run", ENDPOINT_FILE_NAME));
    expect(paths.legacySocketPath).toBe(path.win32.join("C:\\Users\\u\\AppData\\Local", "laji", "run", LEGACY_SOCKET_NAME));
  });

  it("falls back to %USERPROFILE%\\AppData\\Local when LOCALAPPDATA is unset (same rule as core::config)", () => {
    const paths = discoverEndpointPaths({ USERPROFILE: "C:\\Users\\u" }, "", "win32");
    expect(paths.endpointFile).toBe(path.win32.join("C:\\Users\\u", "AppData", "Local", "laji", "run", ENDPOINT_FILE_NAME));
  });

  it("lets LAJI_DATA_DIR win on Windows too", () => {
    const paths = discoverEndpointPaths({ LAJI_DATA_DIR: "D:\\nerve-data", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "", "win32");
    expect(paths.endpointFile).toBe(path.win32.join("D:\\nerve-data", "run", ENDPOINT_FILE_NAME));
  });

  it("falls back to the data directory's run/ subdirectory", () => {
    const paths = discoverEndpointPaths({ LAJI_DATA_DIR: "/tmp/nerve-data" });
    expect(paths.endpointFile).toBe(path.join("/tmp/nerve-data", "run", ENDPOINT_FILE_NAME));
  });

  it("honours an explicit endpoint-file override, including ~ expansion", () => {
    const paths = discoverEndpointPaths({ XDG_RUNTIME_DIR: "/run/user/1000" }, "~/custom/daemon.endpoint");
    expect(paths.endpointFile).toBe(path.join(os.homedir(), "custom", "daemon.endpoint"));
    // The legacy socket keeps following the environment; only the endpoint file is overridden.
    expect(paths.legacySocketPath).toBe(path.join("/run/user/1000", "laji", LEGACY_SOCKET_NAME));
  });

  it("uses the platform default when nothing is configured", () => {
    const paths = discoverEndpointPaths({ HOME: "/home/u" });
    expect(paths.endpointFile.endsWith(path.join(ENDPOINT_FILE_NAME))).toBe(true);
    expect(paths.endpointFile).toContain("laji");
  });
});

describe("sharedEndpointFilePath", () => {
  it("ignores an injected private XDG_RUNTIME_DIR and resolves the stable per-user path", () => {
    const shared = sharedEndpointFilePath(
      {
        XDG_RUNTIME_DIR: "C:\\Users\\u\\AppData\\Local\\Temp\\laji-engine-4242",
        LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      },
      "win32",
    );
    expect(shared).toBe(path.win32.join("C:\\Users\\u\\AppData\\Local", "laji", "run", ENDPOINT_FILE_NAME));
    expect(shared).not.toContain("laji-engine-");
  });

  it("matches the plain runtime dir when no private dir is injected", () => {
    const env = { LAJI_DATA_DIR: "/tmp/nerve-data" };
    expect(sharedEndpointFilePath(env, "linux")).toBe(
      path.posix.join("/tmp/nerve-data", "run", ENDPOINT_FILE_NAME),
    );
  });
});

describe("startTimeoutMs", () => {
  it("gives a Windows install more time than a Unix one", () => {
    expect(startTimeoutMs({}, "win32")).toBe(WINDOWS_START_TIMEOUT_MS);
    expect(startTimeoutMs({}, "linux")).toBe(DEFAULT_START_TIMEOUT_MS);
    expect(WINDOWS_START_TIMEOUT_MS).toBeGreaterThan(DEFAULT_START_TIMEOUT_MS);
  });

  it("honours the environment override", () => {
    expect(startTimeoutMs({ [START_TIMEOUT_ENV]: "45000" }, "win32")).toBe(45_000);
    expect(startTimeoutMs({ [START_TIMEOUT_ENV]: "1500.7" }, "linux")).toBe(1500);
  });

  it("allows two minutes on Windows dev mirror", () => {
    expect(startTimeoutMs({ NERVE_DEV_ROOT: "C:\\laji-dev" }, "win32")).toBe(DEV_WINDOWS_START_TIMEOUT_MS);
    expect(DEV_WINDOWS_START_TIMEOUT_MS).toBe(120_000);
  });

  it("keeps the default for an unusable override and reports it", () => {
    const warnings: string[] = [];
    const log = { info: () => undefined, warn: (m: string) => warnings.push(m), error: () => undefined };
    expect(startTimeoutMs({ [START_TIMEOUT_ENV]: "" }, "linux", log)).toBe(DEFAULT_START_TIMEOUT_MS);
    expect(startTimeoutMs({ [START_TIMEOUT_ENV]: "soon" }, "linux", log)).toBe(DEFAULT_START_TIMEOUT_MS);
    expect(startTimeoutMs({ [START_TIMEOUT_ENV]: "10" }, "linux", log)).toBe(DEFAULT_START_TIMEOUT_MS);
    expect(warnings).toHaveLength(2);
  });
});

describe("contentSecurityPolicy", () => {
  it("blocks everything by default and allows no remote origin in production", () => {
    const csp = contentSecurityPolicy(null);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self' laji-plugin: laji-media: data: blob:");
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("frame-src 'self' laji-plugin: laji-media: https:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("http://");
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
  });

  it("adds only the Vite dev server (and its HMR socket) in development", () => {
    const csp = contentSecurityPolicy("http://localhost:5173");
    expect(csp).toContain("script-src 'self' http://localhost:5173 'unsafe-inline' 'unsafe-eval'");
    expect(csp).toContain("ws://localhost:5173");
    expect(csp).toContain("default-src 'none'");
  });
});
