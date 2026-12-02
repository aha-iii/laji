// Path rules for the `laji-plugin://` scheme — kept free of the Electron API so
// they can be unit-tested (mirrors how `csp.ts` is split from `window.ts`).
//
// `laji-plugin://<pluginId>/<relativePath>` serves a file inside that plugin's
// install directory. The directory itself comes from the plugin registry
// (`<installRoot>/<id>/<version>/`), not from string concatenation here — the
// resolver only confines a relative path to a root it is handed.

import * as path from "node:path";

export const PLUGIN_SCHEME = "laji-plugin";

/** Plugin id doubles as the URL host, so it must be a safe single path segment. */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** Asset types a plugin entry may reference. Anything else is refused. */
const MIME: ReadonlyMap<string, string> = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".woff2", "font/woff2"],
]);

export function pluginAssetMime(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return null;
  return MIME.get(fileName.slice(dot).toLowerCase()) ?? null;
}

export function isValidPluginId(pluginId: string): boolean {
  return PLUGIN_ID_RE.test(pluginId) && pluginId !== "." && pluginId !== "..";
}

/**
 * Resolve a plugin-relative asset path against `pluginRoot`. Returns null for
 * anything that escapes the root or has a non-allowlisted extension.
 */
export function resolvePluginAssetPath(pluginRoot: string, relativePath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return null;
  }
  if (decoded === "" || decoded.includes("\0") || decoded.includes("\\")) return null;
  if (decoded.startsWith("/")) return null;

  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return null;
  }
  if (pluginAssetMime(segments[segments.length - 1]!) === null) return null;

  const root = path.resolve(pluginRoot);
  const target = path.resolve(root, decoded);
  // `path.relative` rather than a string prefix: `/plugins/ab` must not admit
  // `/plugins/abc/...`, and the check has to survive Windows drive casing.
  const rel = path.relative(root, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;

  return target;
}
