// Resolve Laji workspace paths when building from a partial mirror (e.g. %LOCALAPPDATA%/laji-dev).
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/** Canonical checkout (waf tree). Set by dev-windows before mirror builds. */
export function canonicalLajiRoot(fallback) {
  const fromEnv = process.env.LAJI_DEV_REPO?.trim();
  if (fromEnv && existsSync(resolve(fromEnv, "package.json"))) {
    return resolve(fromEnv);
  }
  return fallback;
}

/** Prefer `relPath` under workspaceRoot; fall back to canonical tree when missing in mirror. */
export function resolveLajiPath(workspaceRoot, relPath) {
  const local = resolve(workspaceRoot, relPath);
  if (existsSync(local)) return local;
  const canon = canonicalLajiRoot(workspaceRoot);
  if (canon !== workspaceRoot) {
    const upstream = resolve(canon, relPath);
    if (existsSync(upstream)) return upstream;
  }
  // Dev mirror (%LOCALAPPDATA%/laji-dev) may lag; walk up from cwd for a full checkout.
  let dir = workspaceRoot;
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, relPath);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return local;
}
