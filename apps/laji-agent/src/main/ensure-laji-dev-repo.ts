// When Electron is reopened without dev.mjs (taskbar), inherit repo root for bundled packs.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { inferDevMirrorRoot } from "./ensure-dev-agent-data-dir";

const CANONICAL_MARKER = ".laji-canonical-root";

function readMarkerFile(markerPath: string): string | null {
  try {
    if (!fs.existsSync(markerPath)) return null;
    const root = fs.readFileSync(markerPath, "utf8").trim();
    return root !== "" ? root : null;
  } catch {
    return null;
  }
}

/** First repo root that contains `packs/experts` or `packs/skills`. */
function findRepoRootByPacksWalk(appRoot: string): string | null {
  let dir = path.resolve(appRoot);
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, "packs", "experts")) ||
      fs.existsSync(path.join(dir, "packs", "skills"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Set `LAJI_DEV_REPO` when missing so bundled skills/experts markets resolve in dev
 * (repo checkout, laji-dev mirror, or canonical marker from dev-windows sync).
 */
export function ensureLajiDevRepoEnv(appRoot: string, packaged: boolean, log: Logger): void {
  if (packaged) return;
  if (process.env.LAJI_DEV_REPO?.trim()) return;

  const mirror = inferDevMirrorRoot(appRoot);
  const markerCandidates = [
    mirror ? path.join(mirror, CANONICAL_MARKER) : null,
    path.join(path.resolve(appRoot, "..", ".."), CANONICAL_MARKER),
  ].filter((p): p is string => p !== null);

  for (const marker of markerCandidates) {
    const root = readMarkerFile(marker);
    if (root) {
      process.env.LAJI_DEV_REPO = root;
      log.info(`LAJI_DEV_REPO=${root} (from ${marker})`);
      return;
    }
  }

  const walked = findRepoRootByPacksWalk(appRoot);
  if (walked) {
    process.env.LAJI_DEV_REPO = walked;
    log.info(`LAJI_DEV_REPO=${walked} (inferred from packs/)`);
  }
}
