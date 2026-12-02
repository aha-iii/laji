// Diff base for the files a run changed.
//
// A `FilesChanged` entry names the checkpoint the run took before its first
// write, so the "before" side of a diff is that snapshot — not `git HEAD` (the
// file may be untracked, or the working tree may have carried unrelated edits
// before the run) and not the tool preview (hunks only, and absent for MCP
// tools). `GetCheckpointFile` returns it; this module maps the answer to what an
// editor can show and is shared by both clients' hosts.

import { GrpcCode, isGrpcError } from "./errors";
import type { GetCheckpointFileResponseProto } from "../shared/protocol";

/** Subset of `DaemonClient` this module needs, so it can be unit-tested without gRPC. */
export interface CheckpointFileReader {
  getCheckpointFile(checkpointId: string, path: string, maxBytes?: number): Promise<GetCheckpointFileResponseProto>;
}

export interface CheckpointFileBase {
  /** Snapshot content; empty string when the run created the file. */
  text: string;
  /** false = the run created the file (the diff starts from nothing). */
  existedBefore: boolean;
  /** Content was cut at `maxBytes`; the diff shows a prefix only. */
  truncated: boolean;
}

/** Why no base is available; callers turn this into a message or a plain file view. */
export type CheckpointBaseUnavailable =
  | { reason: "notSnapshotted" }
  | { reason: "tooLarge" }
  | { reason: "binary" }
  | { reason: "unsupported" }
  | { reason: "error"; detail: string };

export type CheckpointBaseResult = { ok: true; base: CheckpointFileBase } | ({ ok: false } & CheckpointBaseUnavailable);

/**
 * Fetch the pre-run content of `path`.
 *
 * `maxBytes = 0` leaves the cap to the daemon. Binary content (a NUL byte in the
 * decoded text) is reported instead of returned: editors would render it as
 * mojibake. Every failure is classified, never thrown, because a missing diff
 * base must degrade to "open the file" rather than break the click.
 */
export async function checkpointFileBase(
  client: CheckpointFileReader,
  checkpointId: string,
  path: string,
  maxBytes = 0,
): Promise<CheckpointBaseResult> {
  if (checkpointId === "" || path === "") return { ok: false, reason: "notSnapshotted" };
  let res: GetCheckpointFileResponseProto;
  try {
    res = await client.getCheckpointFile(checkpointId, path, maxBytes);
  } catch (e) {
    if (isGrpcError(e)) {
      if (e.code === GrpcCode.NOT_FOUND) return { ok: false, reason: "notSnapshotted" };
      if (e.code === GrpcCode.UNIMPLEMENTED) return { ok: false, reason: "unsupported" };
    }
    return { ok: false, reason: "error", detail: describeUnknown(e) };
  }
  if (res.too_large) return { ok: false, reason: "tooLarge" };
  if (!res.exists_before) return { ok: true, base: { text: "", existedBefore: false, truncated: false } };
  const text = decodeUtf8(res.content);
  if (text.includes("\u0000")) return { ok: false, reason: "binary" };
  return { ok: true, base: { text, existedBefore: true, truncated: res.truncated === true } };
}

/** `bytes` field as delivered by `@grpc/proto-loader` (Buffer), a plain Uint8Array, or absent. */
function decodeUtf8(content: Uint8Array | undefined): string {
  if (!content || content.length === 0) return "";
  return new TextDecoder("utf-8").decode(content);
}

function describeUnknown(e: unknown): string {
  if (isGrpcError(e) && typeof e.details === "string" && e.details !== "") return e.details;
  return e instanceof Error ? e.message : String(e);
}
