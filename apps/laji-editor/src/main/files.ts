// Workspace file access for the renderer: `.gitignore`-aware listing for the
// `@` picker, lazy directory tree and bounded file reads. Every path is resolved
// inside the workspace root; anything else is rejected before touching the disk.
//
// Diff bases are not read here: the "before" side of a changed file comes from
// the run's checkpoint (`GetCheckpointFile`, see main/session.ts).

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import ignore from "ignore";

import type { FileBlobPreview, FileContent, SavedPasteItem, SavePasteItemInput, TreeEntry } from "../shared/desktop-messages";
import { rankFiles } from "../shared/file-search";
import type { FileMatch } from "../shared/file-search";

/** Never listed or expanded, regardless of `.gitignore` (generated / dependency / VCS directories). */
export const DEFAULT_EXCLUDED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", "target", "dist", "build", "out", ".next", "__pycache__", ".venv"]);
/** Upper bound for the `@` picker index; larger repositories get a partial list (documented limitation). */
export const FILE_LIST_LIMIT = 20_000;
/** File list cache lifetime; the picker is opened many times in a row while the tree rarely changes. */
export const FILE_LIST_TTL_MS = 10_000;
/** Reads beyond this are cut; Monaco stays responsive and the renderer shows a truncation note. */
export const FILE_READ_MAX_BYTES = 2 * 1024 * 1024;
/** Upper bound per pasted / dropped attachment written to `.laji/paste/`. */
export const PASTE_MAX_BYTES = 15 * 1024 * 1024;
/** Attachment thumbnail / in-app preview cap. */
export const PREVIEW_MAX_BYTES = 12 * 1024 * 1024;
const PASTE_REL_DIR = ".laji/paste";
const BINARY_PROBE_BYTES = 8 * 1024;

type Ignorer = ReturnType<typeof ignore>;

interface IgnoreLayer {
  /** Directory the `.gitignore` lives in (absolute). */
  dir: string;
  ig: Ignorer;
}

/** Resolve `rel` inside `root`; null when it escapes (`..`, absolute path, drive change). */
export function resolveInside(root: string, rel: string): string | null {
  const abs = path.resolve(root, rel);
  const relative = path.relative(root, abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return abs;
}

/** Workspace-relative paths to try when agents use shorthand monorepo paths. */
export function filePathCandidates(rel: string): string[] {
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  const out: string[] = [normalized];
  if (normalized.startsWith("webview/")) {
    out.push(`Nerve-agent/apps/vscode-extension/${normalized}`);
  }
  return [...new Set(out)];
}

/** First candidate that resolves inside `root` and exists on disk; otherwise the primary candidate. */
export async function resolveReadablePath(root: string, rel: string): Promise<{ rel: string; abs: string } | null> {
  for (const candidate of filePathCandidates(rel)) {
    const abs = resolveInside(root, candidate);
    if (!abs) continue;
    try {
      const stat = await fsp.stat(abs);
      if (stat.isFile()) return { rel: candidate, abs };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const primary = resolveInside(root, filePathCandidates(rel)[0]!);
  if (!primary) return null;
  return { rel: filePathCandidates(rel)[0]!, abs: primary };
}

export function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function loadLayer(dir: string): IgnoreLayer | null {
  try {
    const text = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    return { dir, ig: ignore().add(text) };
  } catch {
    return null;
  }
}

/** True when any `.gitignore` between the root and the entry's directory matches it. */
function isIgnored(layers: readonly IgnoreLayer[], abs: string, isDir: boolean): boolean {
  for (const layer of layers) {
    let rel = path.relative(layer.dir, abs).split(path.sep).join("/");
    if (rel === "" || rel.startsWith("..")) continue;
    if (isDir) rel += "/";
    if (layer.ig.ignores(rel)) return true;
  }
  return false;
}

export class WorkspaceFiles {
  private cache: { root: string; atMs: number; files: string[]; truncated: boolean } | null = null;

  /** Workspace-relative file paths (`/` separated), `.gitignore` aware, sorted; cached for `FILE_LIST_TTL_MS`. */
  async listFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
    const now = Date.now();
    if (this.cache && this.cache.root === root && now - this.cache.atMs < FILE_LIST_TTL_MS) {
      return { files: this.cache.files, truncated: this.cache.truncated };
    }
    const files: string[] = [];
    let truncated = false;
    const rootLayer = loadLayer(root);
    const walk = async (dir: string, layers: IgnoreLayer[]): Promise<void> => {
      if (truncated) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (truncated) return;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (DEFAULT_EXCLUDED_DIRS.has(e.name) || isIgnored(layers, abs, true)) continue;
          const nested = loadLayer(abs);
          await walk(abs, nested ? [...layers, nested] : layers);
        } else if (e.isFile()) {
          if (isIgnored(layers, abs, false)) continue;
          if (files.length >= FILE_LIST_LIMIT) {
            truncated = true;
            return;
          }
          files.push(toPosixRelative(root, abs));
        }
      }
    };
    await walk(root, rootLayer ? [rootLayer] : []);
    this.cache = { root, atMs: now, files, truncated };
    return { files, truncated };
  }

  async search(root: string, query: string, limit: number): Promise<FileMatch[]> {
    const { files } = await this.listFiles(root);
    if (query.trim() === "") return files.slice(0, limit).map((p) => ({ path: p, score: 0 }));
    return rankFiles(files, query.trim(), limit);
  }

  /** One level of the tree; directories first. Ignored entries are included but flagged. */
  async tree(root: string, relDir: string): Promise<TreeEntry[]> {
    const abs = resolveInside(root, relDir === "" ? "." : relDir);
    if (!abs) throw new Error(`path escapes the workspace: ${relDir}`);
    const layers = collectLayers(root, abs);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const out: TreeEntry[] = [];
    for (const e of entries) {
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      const full = path.join(abs, e.name);
      out.push({
        name: e.name,
        path: toPosixRelative(root, full),
        kind: isDir ? "dir" : "file",
        ignored: (isDir && DEFAULT_EXCLUDED_DIRS.has(e.name)) || isIgnored(layers, full, isDir),
      });
    }
    out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
    return out;
  }

  /** Persist UTF-8 text for an existing workspace file; rejects escapes, directories, and binary payloads. */
  async write(root: string, rel: string, content: string): Promise<{ path: string; sizeBytes: number }> {
    const resolved = await resolveReadablePath(root, rel);
    if (!resolved) throw new Error(`path escapes the workspace: ${rel}`);
    const { rel: writeRel, abs } = resolved;
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) throw new Error(`not a regular file: ${writeRel}`);
    const bytes = Buffer.from(content, "utf8");
    if (bytesIncludesNul(bytes)) throw new Error(`binary content not supported: ${writeRel}`);
    if (bytes.length > FILE_READ_MAX_BYTES) {
      throw new Error(`content exceeds write limit (${FILE_READ_MAX_BYTES} bytes): ${writeRel}`);
    }
    await fsp.writeFile(abs, bytes);
    this.cache = null;
    return { path: writeRel, sizeBytes: bytes.length };
  }

  async read(root: string, rel: string): Promise<FileContent> {
    const resolved = await resolveReadablePath(root, rel);
    if (!resolved) throw new Error(`path escapes the workspace: ${rel}`);
    const { rel: readRel, abs } = resolved;
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) throw new Error(`not a regular file: ${readRel}`);
    const handle = await fsp.open(abs, "r");
    try {
      const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, stat.size));
      await handle.read(probe, 0, probe.length, 0);
      if (probe.includes(0)) {
        return { path: readRel, content: "", sizeBytes: stat.size, truncated: false, binary: true };
      }
      const toRead = Math.min(stat.size, FILE_READ_MAX_BYTES);
      const buf = Buffer.alloc(toRead);
      await handle.read(buf, 0, toRead, 0);
      return { path: readRel, content: buf.toString("utf8"), sizeBytes: stat.size, truncated: stat.size > toRead, binary: false };
    } finally {
      await handle.close();
    }
  }

  /** Base64 payload for in-app image preview; null when missing, too large, or not a file. */
  async readBlob(root: string, rel: string): Promise<FileBlobPreview | null> {
    const resolved = await resolveReadablePath(root, rel);
    if (!resolved) return null;
    const { rel: readRel, abs } = resolved;
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size > PREVIEW_MAX_BYTES) return null;
    const buf = await fsp.readFile(abs);
    return {
      path: readRel,
      mimeType: mimeFromPath(readRel),
      dataBase64: buf.toString("base64"),
      sizeBytes: stat.size,
    };
  }

  /**
   * Persist clipboard / drag-and-drop attachments under `.laji/paste/`, or reuse
   * a path already inside the workspace when `sourcePath` resolves safely.
   */
  async savePaste(root: string, items: SavePasteItemInput[]): Promise<SavedPasteItem[]> {
    if (items.length === 0) return [];
    const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
    await fsp.mkdir(pasteRoot, { recursive: true });
    const out: SavedPasteItem[] = [];
    for (const item of items) {
      if (item.sourcePath.trim() !== "") {
        const rel = relPathIfInside(root, item.sourcePath.trim());
        if (rel) {
          out.push({
            path: rel,
            name: path.basename(rel),
            mimeType: item.mimeType,
            binary: await isBinaryFile(resolveInside(root, rel)!),
          });
          continue;
        }
      }
      const bytes = Buffer.from(item.dataBase64, "base64");
      if (bytes.length > PASTE_MAX_BYTES) {
        throw new Error(`paste too large (${bytes.length} bytes; max ${PASTE_MAX_BYTES})`);
      }
      const safeName = sanitizePasteName(item.name);
      const abs = uniquePastePath(pasteRoot, safeName);
      await fsp.writeFile(abs, bytes);
      const rel = toPosixRelative(root, abs);
      out.push({
        path: rel,
        name: path.basename(abs),
        mimeType: item.mimeType,
        binary: bytesIncludesNul(bytes),
      });
      this.cache = null;
    }
    return out;
  }

}

function relPathIfInside(root: string, absOrRel: string): string | null {
  const abs = path.isAbsolute(absOrRel) ? path.normalize(absOrRel) : resolveInside(root, absOrRel);
  if (!abs) return null;
  return toPosixRelative(root, abs);
}

/** Longest paste file name we write (bytes, not chars): macOS allows 255 per path component. */
const PASTE_NAME_MAX_BYTES = 180;

/**
 * `\w` is ASCII-only, so a 中文 file name used to land in `.laji/paste/` as `____.png` and the
 * composer chip showed exactly that. Replace only what cannot be in a file name.
 */
function sanitizePasteName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[^\p{L}\p{N}\p{M}._()+@,\- ]/gu, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "");
  return truncatePasteName(cleaned === "" ? "paste.bin" : cleaned);
}

/** Byte-wise cut that keeps the extension: a long CJK stem overflows the 255-byte limit. */
function truncatePasteName(name: string): string {
  if (Buffer.byteLength(name) <= PASTE_NAME_MAX_BYTES) return name;
  const ext = path.extname(name);
  let stem = ext ? name.slice(0, -ext.length) : name;
  while (stem !== "" && Buffer.byteLength(stem + ext) > PASTE_NAME_MAX_BYTES) stem = stem.slice(0, -1);
  return `${stem}${ext}`;
}

function uniquePastePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 2; i < 10_000; i++) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error("too many paste name collisions");
}

async function isBinaryFile(abs: string): Promise<boolean> {
  const handle = await fsp.open(abs, "r");
  try {
    const probe = Buffer.alloc(BINARY_PROBE_BYTES);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    return bytesIncludesNul(probe.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function bytesIncludesNul(buf: Buffer): boolean {
  return buf.includes(0);
}

function mimeFromPath(rel: string): string {
  const ext = path.extname(rel).slice(1).toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}


/** `.gitignore` layers from the root down to (and including) `absDir`. */
function collectLayers(root: string, absDir: string): IgnoreLayer[] {
  const layers: IgnoreLayer[] = [];
  const rel = path.relative(root, absDir);
  const parts = rel === "" ? [] : rel.split(path.sep);
  let dir = root;
  const first = loadLayer(dir);
  if (first) layers.push(first);
  for (const part of parts) {
    dir = path.join(dir, part);
    const layer = loadLayer(dir);
    if (layer) layers.push(layer);
  }
  return layers;
}
