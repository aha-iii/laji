// Packaged internal-test builds carry the dev machine's user-level Laji assets at
// `resources/internal-test/laji/` (skills, experts, rules, MCP connectors, memory).
// On first launch — and after a build whose bundle differs — the missing entries are
// copied into the Laji data root so a fresh install behaves like the dev machine.
//
// Deliberately additive: a file the user already has is left alone, so their own skills,
// experts and rules survive an upgrade. Experts are the one thing the app already seeds
// on its own (`ExpertsStore.ensureBundledDefaults`, a fixed four-pack list) — this runs
// first, so a pack the bundle carries is already installed and that seed becomes a no-op.
//
// A marker records the signature of the bundle that was applied so the tree is not
// rescanned on every launch.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { bundledInternalTestDir } from "./ensure-bundled-internal-config";
import { lajiRoot } from "./laji-paths";

/** `<resourcesPath>/internal-test/laji` when the directory exists. */
export function bundledLajiDataDir(): string | null {
  const dir = bundledInternalTestDir();
  if (!dir) return null;
  const sub = path.join(dir, "laji");
  return fs.existsSync(sub) ? sub : null;
}

const MARKER_NAME = ".bundled-laji-data.json";
const MARKER_VERSION = 1;

interface BundleMarker {
  version: number;
  /** `<fileCount>:<totalBytes>` of the bundle that was applied. */
  signature: string;
  appliedAt: string;
}

export interface BundledLajiDataResult {
  copied: number;
  kept: number;
  total: number;
}

/** Sorted POSIX-relative paths of every file under `root`. */
function relativeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}

function signatureOf(root: string, files: readonly string[]): string {
  let bytes = 0;
  for (const rel of files) {
    try {
      bytes += fs.statSync(path.join(root, rel)).size;
    } catch {
      // Vanished mid-scan; the next run re-applies.
    }
  }
  return `${files.length}:${bytes}`;
}

function appliedSignature(root: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, MARKER_NAME), "utf8")) as BundleMarker;
    return parsed.version === MARKER_VERSION ? parsed.signature : null;
  } catch {
    return null;
  }
}

/**
 * Seed the Laji data root from the bundled dev assets. Returns `null` when the build
 * carries no bundle (dev runs, or a build made with `-SkipInternalTest`).
 */
export function ensureBundledLajiData(log: Logger): BundledLajiDataResult | null {
  const src = bundledLajiDataDir();
  if (src === null) return null;
  const files = relativeFiles(src);
  if (files.length === 0) return null;

  const root = lajiRoot();
  const signature = signatureOf(src, files);
  if (appliedSignature(root) === signature) return null;

  let copied = 0;
  let kept = 0;
  for (const rel of files) {
    const dest = path.join(root, rel);
    if (fs.existsSync(dest)) {
      kept += 1;
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(src, rel), dest);
      copied += 1;
    } catch (e) {
      log.warn(`bundled asset copy failed (${rel}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  try {
    fs.mkdirSync(root, { recursive: true });
    const marker: BundleMarker = {
      version: MARKER_VERSION,
      signature,
      appliedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(root, MARKER_NAME), `${JSON.stringify(marker, null, 2)}\n`, "utf8");
  } catch (e) {
    log.warn(`bundled asset marker write failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  log.info(`bundled laji data: ${copied} copied, ${kept} kept (${files.length} in bundle)`);
  return { copied, kept, total: files.length };
}
