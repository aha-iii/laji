// Avatars shipped inside expert packs.
//
// The renderer runs under a strict CSP (`img-src 'self' data: blob: https:`), so an installed
// avatar is inlined as a data URI instead of being loaded from disk or a custom protocol.
// Anything oversized or unreadable degrades to `null` and the hub falls back to its letter mark.

import * as fs from "node:fs";
import * as path from "node:path";

import { avatarMimeType } from "../shared/expert-format";

/** Hard ceiling: avatars ride inside every `experts:list` / `experts:market` payload. */
export const AVATAR_MAX_BYTES = 256 * 1024;

export function avatarDataUriFromFile(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > AVATAR_MAX_BYTES) return null;
    const buf = fs.readFileSync(absPath);
    return `data:${avatarMimeType(path.basename(absPath))};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

/** Read a pack-relative avatar; `relPath` is expected to have passed `isSafePackRelPath`. */
export function readPackAvatar(packDir: string, relPath: string | undefined): string | null {
  if (relPath === undefined) return null;
  return avatarDataUriFromFile(path.join(packDir, relPath));
}
