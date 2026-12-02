// Sidecar binary preflight before spawn (Windows DLL / missing exe).
// Fail fast with product-facing codes instead of waiting for Ping timeout.

import * as fs from "node:fs";
import * as path from "node:path";

export type SidecarPreflightOk = { ok: true };
export type SidecarPreflightErr = {
  ok: false;
  /** Stable code for UI mapping. */
  code: "missing_binary" | "missing_runtime_dll";
  /** Engineering detail for logs only. */
  detail: string;
};

export type SidecarPreflight = SidecarPreflightOk | SidecarPreflightErr;

/**
 * When spawning `laji(.exe)` on win32, ensure sibling mingw runtime DLLs exist
 * (gnullvm cross builds link libc++ dynamically).
 */
export function preflightSidecarLauncher(
  command: string,
  platform: NodeJS.Platform = process.platform,
): SidecarPreflight {
  const resolved = command.trim();
  if (resolved === "") {
    return { ok: false, code: "missing_binary", detail: "empty launcher path" };
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return { ok: false, code: "missing_binary", detail: `not a file: ${resolved}` };
  }
  if (platform !== "win32") return { ok: true };

  const base = path.basename(resolved).toLowerCase();
  const isLaji = base === "laji" || base === "laji.exe";
  if (!isLaji) return { ok: true };

  const dir = path.dirname(resolved);
  for (const dll of ["libc++.dll", "libunwind.dll"] as const) {
    const full = path.join(dir, dll);
    if (!fs.existsSync(full)) {
      return {
        ok: false,
        code: "missing_runtime_dll",
        detail: `missing ${dll} beside ${resolved}`,
      };
    }
  }
  return { ok: true };
}
