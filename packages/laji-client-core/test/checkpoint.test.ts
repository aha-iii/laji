import { describe, expect, it } from "vitest";

import { checkpointFileBase } from "../src/daemon/checkpoint";
import type { CheckpointFileReader } from "../src/daemon/checkpoint";
import { GrpcCode } from "../src/daemon/errors";
import type { GetCheckpointFileResponseProto } from "../src/shared/protocol";

function reader(answer: GetCheckpointFileResponseProto | Error, seen: { checkpointId?: string; path?: string; maxBytes?: number } = {}): CheckpointFileReader {
  return {
    getCheckpointFile(checkpointId, path, maxBytes) {
      seen.checkpointId = checkpointId;
      seen.path = path;
      seen.maxBytes = maxBytes;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
}

function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe("checkpointFileBase", () => {
  it("returns the snapshot content and forwards the request as given", async () => {
    const seen: { checkpointId?: string; path?: string; maxBytes?: number } = {};
    const res = await checkpointFileBase(
      reader({ exists_before: true, content: bytes("line 1\nline 2\n"), truncated: false, too_large: false }, seen),
      "cp-1",
      "src/a.ts",
      2048,
    );
    expect(res).toEqual({ ok: true, base: { text: "line 1\nline 2\n", existedBefore: true, truncated: false } });
    expect(seen).toEqual({ checkpointId: "cp-1", path: "src/a.ts", maxBytes: 2048 });
  });

  it("reports a file the run created as an empty base", async () => {
    const res = await checkpointFileBase(reader({ exists_before: false, content: bytes(""), truncated: false, too_large: false }), "cp-1", "new.ts");
    expect(res).toEqual({ ok: true, base: { text: "", existedBefore: false, truncated: false } });
  });

  it("keeps the truncation flag so callers can label a partial diff", async () => {
    const res = await checkpointFileBase(reader({ exists_before: true, content: bytes("abc"), truncated: true, too_large: false }), "cp-1", "big.ts", 3);
    expect(res).toEqual({ ok: true, base: { text: "abc", existedBefore: true, truncated: true } });
  });

  it("refuses content that was not snapshotted, is too large or is binary", async () => {
    expect(await checkpointFileBase(reader({ exists_before: true, content: bytes(""), truncated: false, too_large: true }), "cp", "big.bin")).toEqual({
      ok: false,
      reason: "tooLarge",
    });
    const binary = new Uint8Array([0x50, 0x00, 0x4b]);
    expect(await checkpointFileBase(reader({ exists_before: true, content: binary, truncated: false, too_large: false }), "cp", "a.png")).toEqual({
      ok: false,
      reason: "binary",
    });
    expect(await checkpointFileBase(reader(Object.assign(new Error("nope"), { code: GrpcCode.NOT_FOUND })), "cp", "other.ts")).toEqual({
      ok: false,
      reason: "notSnapshotted",
    });
  });

  it("does not call the daemon without a checkpoint id or path", async () => {
    let called = false;
    const client: CheckpointFileReader = {
      getCheckpointFile() {
        called = true;
        return Promise.reject(new Error("must not be called"));
      },
    };
    expect(await checkpointFileBase(client, "", "src/a.ts")).toEqual({ ok: false, reason: "notSnapshotted" });
    expect(await checkpointFileBase(client, "cp", "")).toEqual({ ok: false, reason: "notSnapshotted" });
    expect(called).toBe(false);
  });

  it("separates an old daemon from a real failure", async () => {
    expect(await checkpointFileBase(reader(Object.assign(new Error("x"), { code: GrpcCode.UNIMPLEMENTED })), "cp", "a.ts")).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(
      await checkpointFileBase(reader(Object.assign(new Error("boom"), { code: GrpcCode.INTERNAL, details: "store unavailable" })), "cp", "a.ts"),
    ).toEqual({ ok: false, reason: "error", detail: "store unavailable" });
    expect(await checkpointFileBase(reader(new Error("socket closed")), "cp", "a.ts")).toEqual({ ok: false, reason: "error", detail: "socket closed" });
  });
});
