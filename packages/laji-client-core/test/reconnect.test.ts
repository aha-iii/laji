import { describe, expect, it } from "vitest";

import { DEFAULT_RECONNECT_POLICY, reconnectDelayMs, reconnectSchedule } from "../src/daemon/reconnect";

describe("reconnect policy", () => {
  it("doubles the delay up to the cap and stops after maxAttempts", () => {
    expect(reconnectSchedule({ initialDelayMs: 100, maxDelayMs: 500, maxAttempts: 5 })).toEqual([100, 200, 400, 500, 500]);
    expect(reconnectDelayMs(0)).toBeNull();
    expect(reconnectDelayMs(DEFAULT_RECONNECT_POLICY.maxAttempts + 1)).toBeNull();
  });

  it("default window covers a daemon restart without exceeding ~12 s", () => {
    const total = reconnectSchedule().reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(3_000);
    expect(total).toBeLessThanOrEqual(12_000);
    expect(reconnectSchedule()).toHaveLength(DEFAULT_RECONNECT_POLICY.maxAttempts);
  });
});
