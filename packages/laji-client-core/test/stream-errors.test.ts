import { describe, expect, it } from "vitest";

import {
  friendlyStreamErrorMessage,
  isOversizedStreamMessageError,
  isStreamEndChatError,
  isStreamResumeRetryable,
} from "../src/daemon/errors";

describe("stream error classification", () => {
  const oversized =
    "limit reached (budget, rate limit or quota): Received message larger than max (54526020 vs 33554432)";

  it("detects oversized gRPC frames", () => {
    expect(isOversizedStreamMessageError(oversized)).toBe(true);
    expect(isStreamResumeRetryable(oversized)).toBe(false);
  });

  it("detects friendly oversized copy from describeError", () => {
    const friendly = "stream payload too large (tool output or run event exceeded the gRPC limit)";
    expect(isOversizedStreamMessageError(friendly)).toBe(true);
    expect(isStreamResumeRetryable(friendly)).toBe(false);
  });

  it("treats grpc-js bandwidth/memory limit as non-retryable oversized frames", () => {
    const bandwidth =
      "limit reached (budget, rate limit or quota): Bandwidth exhausted or memory limit exceeded";
    expect(isOversizedStreamMessageError(bandwidth)).toBe(true);
    expect(isStreamResumeRetryable(bandwidth)).toBe(false);
  });

  it("allows reconnect for transient network errors", () => {
    expect(isStreamResumeRetryable("daemon unavailable: connection reset")).toBe(true);
  });

  it("maps oversized errors to friendly copy", () => {
    expect(friendlyStreamErrorMessage(oversized)).toMatch(/stream size limit/);
  });

  it("keeps a status-less stream reset retryable but stops leaking the frame dump", () => {
    // 实机原句：对端 RST_STREAM 但没给 gRPC status。
    const reset = "RST_STREAM code 0 (Call ended without gRPC status)";
    expect(isStreamResumeRetryable(reset)).toBe(true);
    expect(friendlyStreamErrorMessage(reset)).toMatch(/dropped mid-run/);
    expect(friendlyStreamErrorMessage(reset)).not.toMatch(/RST_STREAM/);
  });

  it("treats stream end errors as inline chat errors (no duplicate toast)", () => {
    expect(isStreamEndChatError("stream payload too large (tool output or run event exceeded the gRPC limit)")).toBe(true);
    expect(isStreamEndChatError("")).toBe(false);
    expect(isStreamEndChatError(null)).toBe(false);
  });
});
