// gRPC error → user-facing text. Codes follow `@grpc/grpc-js` `status` numbering;
// the enum is duplicated here so `src/shared` consumers and tests need no gRPC import.

export const GrpcCode = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

export interface GrpcLikeError {
  code?: number;
  details?: string;
  message?: string;
}

export function isGrpcError(e: unknown): e is GrpcLikeError {
  return typeof e === "object" && e !== null && typeof (e as GrpcLikeError).code === "number";
}

export class DaemonError extends Error {
  constructor(
    message: string,
    public readonly code: number | null,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

/**
 * Classification of an error for UIs that localise their own text: `code` is
 * the gRPC status name (or `"none"` for plain errors), `detail` the server /
 * error message with the grpc-js prefix removed, `retryable` whether trying
 * again without changing anything can succeed.
 */
export interface ErrorExplanation {
  code: keyof typeof GrpcCode | "none";
  detail: string;
  retryable: boolean;
}

export function explainError(e: unknown): ErrorExplanation {
  if (e instanceof DaemonError) {
    return { code: e.code === null ? "none" : (codeName(e.code) as ErrorExplanation["code"]), detail: e.message, retryable: e.retryable };
  }
  if (isGrpcError(e)) {
    const detail = stripGrpcPrefix((e.details && e.details !== "" ? e.details : e.message) ?? "");
    const name = codeName(e.code);
    const known = Object.prototype.hasOwnProperty.call(GrpcCode, name);
    const retryable = e.code === GrpcCode.UNAVAILABLE || e.code === GrpcCode.DEADLINE_EXCEEDED || e.code === GrpcCode.ABORTED || e.code === GrpcCode.RESOURCE_EXHAUSTED;
    return { code: known ? (name as ErrorExplanation["code"]) : "UNKNOWN", detail, retryable };
  }
  return { code: "none", detail: e instanceof Error ? e.message : String(e), retryable: false };
}

/**
 * Human-readable, single-line description suitable for notifications and the
 * chat notice bar. Every gRPC status code has an entry so a user never sees a
 * bare number; the server detail is appended when present.
 */
export function describeError(e: unknown): string {
  if (e instanceof DaemonError) return e.message;
  if (isGrpcError(e)) {
    const detail = stripGrpcPrefix((e.details && e.details !== "" ? e.details : e.message) ?? "");
    const withDetail = (text: string) => (detail === "" ? text : `${text}: ${detail}`);
    switch (e.code) {
      case GrpcCode.OK:
        return detail;
      case GrpcCode.CANCELLED:
        return "request cancelled";
      case GrpcCode.UNKNOWN:
        return withDetail("daemon reported an unclassified error");
      case GrpcCode.INVALID_ARGUMENT:
        return withDetail("invalid request");
      case GrpcCode.DEADLINE_EXCEEDED:
        return `daemon did not answer in time${detail === "" ? "" : ` (${detail})`}`;
      case GrpcCode.NOT_FOUND:
        return withDetail("not found");
      case GrpcCode.ALREADY_EXISTS:
        return withDetail("already exists");
      case GrpcCode.PERMISSION_DENIED:
        return withDetail("permission denied by the daemon policy");
      case GrpcCode.RESOURCE_EXHAUSTED: {
        const lower = detail.toLowerCase();
        if (isOversizedStreamMessageDetail(lower)) {
          return withDetail(
            "stream payload too large (tool output or run event exceeded the gRPC limit)",
          );
        }
        return withDetail("limit reached (budget, rate limit or quota)");
      }
      case GrpcCode.FAILED_PRECONDITION:
        return withDetail("cannot continue");
      case GrpcCode.ABORTED:
        return withDetail("operation aborted by a concurrent change; retry");
      case GrpcCode.OUT_OF_RANGE:
        return withDetail("value out of range");
      case GrpcCode.UNIMPLEMENTED:
        return withDetail("daemon does not support this RPC (upgrade engine / laji)");
      case GrpcCode.INTERNAL:
        return withDetail("daemon internal error (see the daemon log)");
      case GrpcCode.UNAVAILABLE:
        return `daemon unavailable${detail === "" ? "" : `: ${detail}`} (start it with \`laji daemon start\` or run "Nerve: Restart Daemon")`;
      case GrpcCode.DATA_LOSS:
        return withDetail("daemon reported data loss or corruption");
      case GrpcCode.UNAUTHENTICATED:
        // Token comes from the endpoint file; a mismatch means the file belongs to another daemon instance.
        return `daemon rejected the connection token${detail === "" ? "" : ` (${detail})`}; restart the daemon so the endpoint file is rewritten`;
      default:
        return withDetail(`daemon error (${codeName(e.code)})`);
    }
  }
  if (e instanceof Error) return e.message;
  return String(e);
}

export function isUnavailable(e: unknown): boolean {
  return isGrpcError(e) && e.code === GrpcCode.UNAVAILABLE;
}

/** grpc-js throws when StreamRun / unary RPCs run on a client whose channel was closed. */
export function isChannelShutdown(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /channel has been shut down/i.test(msg);
}

/** Transient daemon loss: UNAVAILABLE gRPC or a disposed grpc-js channel. */
export function isDaemonTransportFailure(e: unknown): boolean {
  return isUnavailable(e) || isChannelShutdown(e) || isDeadlineExceeded(e);
}

/** CreateRun / Ping hung while TCP still accepts (wedged or suspended daemon). */
export function isDeadlineExceeded(e: unknown): boolean {
  return isGrpcError(e) && e.code === GrpcCode.DEADLINE_EXCEEDED;
}

/** Stream disconnect errors are shown inline on the failed run; skip duplicate toast/notice. */
export function isStreamEndChatError(error: string | null | undefined): boolean {
  return Boolean(error && error.trim() !== "");
}

/** grpc-js / HTTP2 wording for frames that exceed `grpc.max_receive_message_length`. */
function isOversizedStreamMessageDetail(lower: string): boolean {
  return (
    lower.includes("message larger than max") ||
    lower.includes("received message larger") ||
    lower.includes("bandwidth exhausted") ||
    lower.includes("memory limit exceeded")
  );
}

/** gRPC frame exceeds receive limit; resume would replay the same oversized event. */
export function isOversizedStreamMessageError(error: string | null | undefined): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return isOversizedStreamMessageDetail(lower) || lower.includes("stream payload too large");
}

/**
 * Whether StreamRun should auto-reconnect and resume after a stream error.
 * Oversized frames and permanent policy failures cannot heal by reconnecting alone.
 */
export function isStreamResumeRetryable(error: string | null | undefined): boolean {
  if (!error) return false;
  if (isOversizedStreamMessageError(error)) return false;
  const lower = error.toLowerCase();
  if (lower.includes("rejected the connection token") || lower.includes("permission denied")) return false;
  if (lower.includes("does not support this rpc") || lower.includes("unimplemented")) return false;
  return true;
}

/** Short, user-facing text for stream disconnect notices (English; hosts may localise). */
export function friendlyStreamErrorMessage(error: string): string {
  if (isOversizedStreamMessageError(error)) {
    return "A tool result or run event exceeded the stream size limit. The run was stopped. Avoid reading huge files or whole directories in one step.";
  }
  // `RST_STREAM code 0 (Call ended without gRPC status)`: the peer closed the stream and never
  // sent a status trailer. Nothing about the run itself — say what happened, not the frame dump.
  const lower = error.toLowerCase();
  if (lower.includes("call ended without grpc status") || lower.includes("rst_stream")) {
    return "The connection to the engine dropped mid-run (stream reset without a status). The run is paused; continue it to resume.";
  }
  return error;
}

export function codeName(code: number | undefined): string {
  for (const [name, value] of Object.entries(GrpcCode)) {
    if (value === code) return name;
  }
  return `code ${code ?? "?"}`;
}

/** grpc-js prefixes `details` with "14 UNAVAILABLE: " in `message`; keep the tail only. */
function stripGrpcPrefix(s: string): string {
  return s.replace(/^\d+\s+[A-Z_]+:\s*/, "");
}
