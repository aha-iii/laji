// MCP HTTP(S) URL checks mirrored from `laji_core::mcp_http_url` (restricted ports / fetch bad ports).

/** Sorted; keep in sync with `laji-core/src/mcp_http_url.rs` RESTRICTED_PORTS. */
export const MCP_HTTP_RESTRICTED_PORTS: readonly number[] = [
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 179, 389, 427, 465, 512,
  513, 514, 515, 526, 530, 531, 532, 540, 548, 556, 563, 587, 601, 636, 993, 995, 2049, 3659, 4045,
  4190, 6000, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
] as const;

const RESTRICTED = new Set(MCP_HTTP_RESTRICTED_PORTS);

function effectivePort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** Returns null when valid; otherwise a short reason token for forms (`url`). */
export function validateMcpHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/.test(trimmed)) return "url";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "url";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "url";
  const port = effectivePort(parsed);
  if (RESTRICTED.has(port)) return "url";
  return null;
}
