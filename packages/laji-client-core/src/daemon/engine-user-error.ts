// Map engineering daemon/lifecycle errors to product copy (no daemon/endpoint/CLI leak).

export type EngineUserErrorCode =
  | "not_ready"
  | "missing_binary"
  | "missing_runtime_dll"
  | "start_timeout"
  | "token_rejected"
  | "unreachable"
  | "open_agent";

/**
 * Classify a lifecycle / gRPC detail string into a stable UI code.
 * Unknown strings → `not_ready` (never echo engineering text to end users).
 */
export function classifyEngineError(detail: string | null | undefined): EngineUserErrorCode {
  const d = (detail ?? "").toLowerCase();
  if (d.includes("open laji agent") || d.includes("请先打开 laji agent") || d.includes("harness owner")) {
    return "open_agent";
  }
  if (d.includes("missing_runtime_dll") || d.includes("libc++") || d.includes("libunwind")) {
    return "missing_runtime_dll";
  }
  if (d.includes("missing_binary") || d.includes("cannot find") || d.includes("not a file")) {
    return "missing_binary";
  }
  if (d.includes("did not become reachable") || (d.includes("within") && d.includes("s ("))) {
    return "start_timeout";
  }
  if (d.includes("rejected the connection token") || d.includes("unauthenticated")) {
    return "token_rejected";
  }
  if (d.includes("unavailable") || d.includes("not reachable") || d.includes("no daemon endpoint")) {
    return "unreachable";
  }
  return "not_ready";
}

/** i18n keys under `notice.engine.*` (laji-ui / mainT). */
export function engineErrorI18nKey(
  code: EngineUserErrorCode,
):
  | "notice.engine.missingBinary"
  | "notice.engine.missingDll"
  | "notice.engine.startTimeout"
  | "notice.engine.tokenRejected"
  | "notice.engine.unreachable"
  | "notice.engine.openAgent"
  | "notice.engine.notReady" {
  switch (code) {
    case "missing_binary":
      return "notice.engine.missingBinary";
    case "missing_runtime_dll":
      return "notice.engine.missingDll";
    case "start_timeout":
      return "notice.engine.startTimeout";
    case "token_rejected":
      return "notice.engine.tokenRejected";
    case "unreachable":
      return "notice.engine.unreachable";
    case "open_agent":
      return "notice.engine.openAgent";
    default:
      return "notice.engine.notReady";
  }
}
