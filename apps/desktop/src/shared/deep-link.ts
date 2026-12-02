// `laji://open?workspace=<absolute path>` deep links. The scheme is
// registered by the app (`app.setAsDefaultProtocolClient`) and by the Windows
// installer (electron-builder `protocols`); the URL arrives in `process.argv`
// (first instance / second-instance) or `open-url` (macOS).

export const DEEP_LINK_SCHEME = "laji";

export type DeepLink = { action: "open"; workspace: string };

/** Absolute POSIX (`/…`), Windows drive (`C:\…` / `C:/…`) or UNC path; the OS dialog produces the same shapes. */
const ABSOLUTE_PATH = /^(\/[^\0]*|[a-zA-Z]:[\\/][^\0]*|\\\\[^\\][^\0]*)$/;

/** Parse one URL; null for anything but a well-formed open link with an absolute workspace path. */
export function parseDeepLink(raw: string): DeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${DEEP_LINK_SCHEME}:`) return null;
  // `laji://open?…` parses with host "open"; `laji:open?…` with pathname "open".
  const action = (url.host || url.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action !== "open") return null;
  const workspace = url.searchParams.get("workspace");
  if (workspace === null) return null;
  const trimmed = workspace.trim();
  if (trimmed === "" || !ABSOLUTE_PATH.test(trimmed)) return null;
  return { action: "open", workspace: trimmed };
}

/** First deep link in a process argument list (Windows / Linux pass the URL as an argument). */
export function deepLinkFromArgv(argv: readonly string[]): DeepLink | null {
  for (const arg of argv) {
    if (arg.startsWith(`${DEEP_LINK_SCHEME}:`)) {
      const parsed = parseDeepLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}
