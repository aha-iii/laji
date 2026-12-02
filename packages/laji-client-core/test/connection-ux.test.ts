import { describe, expect, it } from "vitest";

import {
  CONNECTION_BAR_GRACE_MS,
  RECOVER_RETRY_MAX_MS,
  RECOVER_RETRY_MS,
  recoverRetryDelayMs,
  shouldShowConnectionBar,
} from "../src/daemon/connection-ux";
import type { ConnectionState } from "../src/shared/model";

describe("connection UX", () => {
  it("backs off recover delay exponentially then caps", () => {
    expect(recoverRetryDelayMs(0)).toBe(RECOVER_RETRY_MS);
    expect(recoverRetryDelayMs(1)).toBe(RECOVER_RETRY_MS * 2);
    expect(recoverRetryDelayMs(2)).toBe(RECOVER_RETRY_MS * 4);
    expect(recoverRetryDelayMs(10)).toBe(RECOVER_RETRY_MAX_MS);
  });

  it("hides ConnectionBar while connecting or starting", () => {
    const connecting: ConnectionState = {
      status: "connecting",
      version: null,
      socketPath: "/tmp/x",
      detail: null,
      disconnectedSinceMs: null,
    };
    expect(shouldShowConnectionBar(connecting)).toBe(false);
  });

  it("shows ConnectionBar only after disconnect grace", () => {
    const now = 1_000_000;
    const fresh: ConnectionState = {
      status: "disconnected",
      version: null,
      socketPath: "/tmp/x",
      detail: "lost",
      disconnectedSinceMs: now - 1_000,
    };
    const stale: ConnectionState = {
      ...fresh,
      disconnectedSinceMs: now - CONNECTION_BAR_GRACE_MS - 1,
    };
    expect(shouldShowConnectionBar(fresh, now)).toBe(false);
    expect(shouldShowConnectionBar(stale, now)).toBe(true);
  });
});
