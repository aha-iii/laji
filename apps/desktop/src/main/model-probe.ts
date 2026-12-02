// Connection test for a model provider: one GET to the provider's models
// endpoint with the credential the user typed, classified into an actionable
// failure reason. Runs in the main process (the renderer has no network access
// under the CSP) and never persists the key; the daemon is not involved because
// a run would only fail at the first model call with a generic model_error.

import type { ModelProbeFailure, ModelProbeRequest, ModelProbeResult } from "../shared/providers";
import { PROBE_MODELS_MAX } from "../shared/providers";

/** A models listing is a small response; slower than this and the endpoint is effectively unusable for chat. */
export const PROBE_TIMEOUT_MS = 8_000;
/** Anthropic requires the API version header on every request. */
const ANTHROPIC_VERSION = "2023-06-01";

export interface FetchLike {
  (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }): Promise<{ status: number; text(): Promise<string> }>;
}

/** Models endpoint for the wire provider; Anthropic lists under `/v1/models`, OpenAI-compatible under `<base>/models`. */
export function probeEndpoint(req: ModelProbeRequest): string | null {
  const base = req.baseUrl.trim().replace(/\/+$/, "");
  if (base === "") return null;
  try {
    const u = new URL(base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  } catch {
    return null;
  }
  if (req.provider === "anthropic") return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  return `${base}/models`;
}

function headersFor(req: ModelProbeRequest): Record<string, string> {
  if (req.provider === "anthropic") return { "x-api-key": req.apiKey, "anthropic-version": ANTHROPIC_VERSION };
  return req.apiKey === "" ? {} : { Authorization: `Bearer ${req.apiKey}` };
}

/** Model ids from an OpenAI-style (`data[].id`) or Anthropic-style (`data[].id`) listing; null when the body is not such a list. */
export function parseModelIds(body: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const data = (parsed as { data?: unknown; models?: unknown } | null)?.data ?? (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    const id = (item as { id?: unknown; name?: unknown } | null)?.id ?? (item as { name?: unknown } | null)?.name;
    if (typeof id === "string" && id !== "") ids.push(id);
  }
  return ids;
}

/** Map a transport-level failure (`fetch` rejection) to a reason; unknown errors count as refused with the raw text. */
export function classifyNetworkError(e: unknown): { reason: ModelProbeFailure; detail: string } {
  const err = e as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const code = err?.cause?.code ?? err?.code ?? "";
  const message = err?.cause?.message ?? err?.message ?? String(e);
  if (err?.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return { reason: "timeout", detail: message };
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { reason: "dns", detail: message };
  if (code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH") return { reason: "refused", detail: message };
  if (/certificate|SSL|TLS|CERT_/i.test(`${code} ${message}`)) return { reason: "tls", detail: message };
  return { reason: "refused", detail: message };
}

export function classifyStatus(status: number): ModelProbeFailure | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "http";
}

export async function probeModelProvider(req: ModelProbeRequest, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = PROBE_TIMEOUT_MS): Promise<ModelProbeResult> {
  const endpoint = probeEndpoint(req);
  if (endpoint === null) return { ok: false, reason: "invalid_url", detail: req.baseUrl, endpoint: req.baseUrl };
  // Anthropic and the hosted OpenAI-compatible providers reject anonymous calls; a
  // local gateway (Ollama) accepts them, so the check is per URL rather than per provider.
  const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:|\/|$)/.test(endpoint);
  if (req.apiKey.trim() === "" && !local) return { ok: false, reason: "missing_key", detail: "", endpoint };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetchImpl(endpoint, { method: "GET", headers: headersFor(req), signal: controller.signal });
    const latencyMs = Date.now() - t0;
    const body = await res.text();
    const failure = classifyStatus(res.status);
    if (failure !== null) return { ok: false, reason: failure, detail: `HTTP ${res.status}${summarizeBody(body)}`, endpoint };
    const ids = parseModelIds(body);
    if (ids === null) return { ok: false, reason: "invalid_response", detail: summarizeBody(body).trim(), endpoint };
    const wanted = req.modelId.trim();
    return {
      ok: true,
      latencyMs,
      models: ids.slice(0, PROBE_MODELS_MAX),
      modelListed: wanted === "" || ids.length === 0 ? null : ids.includes(wanted),
      endpoint,
    };
  } catch (e) {
    const { reason, detail } = classifyNetworkError(e);
    return { ok: false, reason, detail, endpoint };
  } finally {
    clearTimeout(timer);
  }
}

/** First line of an error body, capped, for the detail text; JSON `error.message` preferred. */
function summarizeBody(body: string): string {
  const MAX = 160;
  let text = body.trim();
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const m = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message);
    if (typeof m === "string" && m !== "") text = m;
  } catch {
    // Not JSON: keep the raw first line.
    text = text.split("\n")[0] ?? "";
  }
  if (text === "") return "";
  return `: ${text.length > MAX ? `${text.slice(0, MAX)}…` : text}`;
}
