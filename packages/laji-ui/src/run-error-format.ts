import type { MessageKey } from "./i18n";

export type RunErrorAction = "settings" | "reconnect";

export interface RunErrorView {
  titleKey: MessageKey;
  bodyKey?: MessageKey;
  detail?: string;
  action?: RunErrorAction;
}

/** Map daemon error codes/messages to actionable copy for the conversation UI. */
export function formatRunError(code: string, message: string): RunErrorView {
  const text = message.trim();
  const lower = `${code} ${text}`.toLowerCase();

  if (lower.includes("json schema") || lower.includes("jsonschema") || lower.includes("compile json")) {
    return { titleKey: "run.error.toolSchema.title", bodyKey: "run.error.toolSchema.body", detail: text };
  }
  if (lower.includes("no api key")) {
    return { titleKey: "run.error.missingKey.title", bodyKey: "run.error.missingKey.body", action: "settings" };
  }
  if (
    lower.includes("decommissioned") ||
    lower.includes("does not exist") ||
    lower.includes("not found") ||
    lower.includes("model_not_found") ||
    lower.includes("invalid model")
  ) {
    return { titleKey: "run.error.modelNotFound.title", bodyKey: "run.error.modelNotFound.body", detail: text, action: "settings" };
  }
  if (lower.includes("unauthorized") || lower.includes("401") || lower.includes("invalid api key") || lower.includes("authentication")) {
    return { titleKey: "run.error.unauthorized.title", bodyKey: "run.error.unauthorized.body", detail: text, action: "settings" };
  }
  if (lower.includes("message larger than max") || lower.includes("received message larger") || lower.includes("stream payload too large")) {
    return { titleKey: "run.error.streamTooLarge.title", bodyKey: "run.error.streamTooLarge.body" };
  }
  // 对端把流 RST 了却没给 gRPC status：这是连接层的事实，不是运行本身的产物，
  // 原始英文（`RST_STREAM code 0 (Call ended without gRPC status)`）不能直接当结论给用户。
  if (
    lower.includes("call ended without grpc status") ||
    lower.includes("rst_stream") ||
    lower.includes("stream_cut") ||
    lower.includes("stream cut")
  ) {
    return { titleKey: "run.error.streamReset.title", bodyKey: "run.error.streamReset.body", detail: text };
  }
  // daemon 重启把上一任没跑完的 run 标死（`daemon_restarted`）。这不是任务失败，
  // 用户什么也没做错；原文 `daemon exited while this run was in progress` 不能当结论上屏。
  if (code === "daemon_restarted" || lower.includes("daemon exited while this run was in progress")) {
    return { titleKey: "run.error.daemonRestarted.title", bodyKey: "run.error.daemonRestarted.body" };
  }
  if (lower.includes("rate limit") || lower.includes("429") || lower.includes("too many requests")) {
    return { titleKey: "run.error.rateLimited.title", bodyKey: "run.error.rateLimited.body", detail: text };
  }
  if (
    lower.includes("transport:") ||
    lower.includes("connection refused") ||
    lower.includes("connection reset") ||
    lower.includes("connection closed") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("broken pipe") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("dns") ||
    lower.includes("network request failed") ||
    lower.includes("fetch failed") ||
    lower.includes("http 502") ||
    lower.includes("http 503") ||
    lower.includes("http 504") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("gateway timeout")
  ) {
    return { titleKey: "run.error.network.title", bodyKey: "run.error.network.body", detail: text, action: "reconnect" };
  }
  if (code === "no_tools" || lower.includes("no_tools:")) {
    return { titleKey: "run.error.noTools.title", bodyKey: "run.error.noTools.body", detail: text, action: "reconnect" };
  }

  return { titleKey: "run.error.generic.title", detail: text !== "" ? text : code };
}
