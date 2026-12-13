// Workspace file access for the renderer: `.gitignore`-aware listing for the
// `@` picker, lazy directory tree and bounded file reads. Every path is resolved
// inside the workspace root; anything else is rejected before touching the disk.
//
// Diff bases are not read here: the "before" side of a changed file comes from
// the run's checkpoint (`GetCheckpointFile`, see main/session.ts).

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import ignore from "ignore";

import type {
  FileBlobPreview,
  FileContent,
  SavePasteItemInput,
  SavePasteResult,
  SavedPasteItem,
  TreeEntry,
} from "../shared/desktop-messages";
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
/** Upper bound per pasted / dropped attachment written to `.laji/paste/` in one IPC call. */
export const PASTE_MAX_BYTES = 15 * 1024 * 1024;
/** 分块上送的粘贴上限：字节不进 IPC，只逐块写盘，只为了挡住误粘的整盘文件。 */
export const PASTE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Attachment thumbnail / in-app preview cap.
 *
 * 12 MiB 而不是 4 MiB：Media Plane 现在会把超预算图降采样后送模型，但发送前用户要看的是
 * 磁盘上的原图（截图常见 4–8 MB）。4 MiB 只够挡住早先的字节门槛，够不着现在的原图。 */
export const PREVIEW_MAX_BYTES = 12 * 1024 * 1024;
const PASTE_REL_DIR = ".laji/paste";
/** 会话只读引用目录的状态文件（相对工作区）。 */
const REFERENCE_DIRS_REL = ".laji/reference-dirs.json";
/** 引用目录上限：界面排不下更多，也避免把半个磁盘塞进白名单。 */
export const REFERENCE_DIRS_MAX = 8;

/** 会话登记的一条外部目录；`write` 会同时进入写路径与沙箱可写根。 */
export interface ReferenceDirEntry {
  path: string;
  mode: "read" | "write";
}

/** 把用户给的目录规整成绝对真实路径；相对路径、不存在、不是目录一律丢掉。 */
async function normalizeReferenceDir(raw: string): Promise<string | null> {
  const trimmed = raw.trim();
  if (trimmed === "" || !path.isAbsolute(trimmed)) return null;
  try {
    const real = await fsp.realpath(trimmed);
    return (await fsp.stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}
const BINARY_PROBE_BYTES = 8 * 1024;

type Ignorer = ReturnType<typeof ignore>;

interface IgnoreLayer {
  /** Directory the `.gitignore` lives in (absolute). */
  dir: string;
  ig: Ignorer;
}

/** Resolve a relative or absolute path inside the workspace root. */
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

/** Resolve an existing workspace file without using conversation or repository-wide matching. */
export async function findReadableFilePath(root: string, rel: string): Promise<{ rel: string; abs: string } | null> {
  for (const candidate of filePathCandidates(rel)) {
    const abs = resolveInside(root, candidate);
    if (!abs) continue;
    try {
      const stat = await fsp.stat(abs);
      if (stat.isFile()) return { rel: toPosixRelative(root, abs), abs };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return null;
}

/** First candidate that resolves inside `root` and exists on disk; otherwise the primary candidate. */
export async function resolveReadablePath(root: string, rel: string): Promise<{ rel: string; abs: string } | null> {
  const found = await findReadableFilePath(root, rel);
  if (found) return found;
  const abs = resolveInside(root, filePathCandidates(rel)[0]!);
  return abs ? { rel: toPosixRelative(root, abs), abs } : null;
}

export function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/**
 * Resolve a loosely written reference (`run-activity.ts` from a conclusion table, or a
 * partial `share/stream/x.ts`) against known workspace paths. Exact wins, then a unique
 * suffix / file name. Ambiguous names resolve to nothing on purpose — opening a
 * different file with the same name is worse than saying "not found".
 */
export function matchWorkspacePath(files: readonly string[], rel: string): string | null {
  const needle = rel.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  if (!needle) return null;
  if (files.includes(needle)) return needle;
  const lower = needle.toLowerCase();
  const suffix = `/${lower}`;
  const bySuffix = files.filter((f) => f.toLowerCase().endsWith(suffix));
  if (bySuffix.length > 0) return only(bySuffix);
  if (needle.includes("/")) return null;
  return only(files.filter((f) => f.slice(f.lastIndexOf("/") + 1).toLowerCase() === lower));
}

/** The single hit, or null when the reference is ambiguous. */
function only(hits: readonly string[]): string | null {
  return hits.length === 1 ? hits[0]! : null;
}

/** Ancestor directories a single anchor contributes to the probe list (deep → shallow). */
const ANCHOR_DEPTH_LIMIT = 8;
/** Upper bound on `stat` probes per click: a conversation can name thousands of paths. */
const ANCHOR_PROBE_LIMIT = 400;
/** Upper bound on the ignored-tree walk used when the index has no suffix hit at all. */
const LOOSE_WALK_LIMIT = 40_000;

/** Normalize a prose reference into a posix relative needle; null when it cannot be one. */
export function pathNeedle(rel: string): string | null {
  const needle = rel.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "").trim();
  if (needle === "" || needle.startsWith("/") || /^[A-Za-z]:/.test(needle)) return null;
  if (needle.split("/").includes("..")) return null;
  return needle;
}

/** Workspace-relative posix form of `abs`, or null when it is outside `root`. */
export function relFromAbs(root: string, abs: string): string | null {
  const norm = path.isAbsolute(abs) ? path.normalize(abs) : resolveInside(root, abs);
  if (!norm) return null;
  const rel = path.relative(root, norm).split(path.sep).join("/");
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? null : rel;
}

/**
 * Probe `rel` under every directory an anchor names, deepest first.
 *
 * Prose writes paths relative to the directory the run was working in: a conclusion says
 * `rev-1/decision-backlog.md` while the file sits in
 * `output/sessions/SESSION-…/rev-1/decision-backlog.md`. A global suffix match cannot see
 * that (every session repeats the same `rev-1/` layout, so it is ambiguous by construction),
 * and the literal read lands on `<root>/rev-1/…` which does not exist. The directories this
 * conversation actually touched are the only thing that tells the two apart.
 */
export async function probeUnderAnchors(
  root: string,
  rel: string,
  anchors: readonly string[],
): Promise<string | null> {
  const needle = pathNeedle(rel);
  if (!needle) return null;
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const anchor of anchors) {
    const norm = relFromAbs(root, anchor);
    if (!norm) continue;
    const segs = norm.split("/").filter((s) => s !== "");
    // The anchor may be a file (`…/rev-1/report.json`) or already a directory (`…/SESSION-x`).
    for (let i = segs.length; i >= 0 && segs.length - i < ANCHOR_DEPTH_LIMIT; i -= 1) {
      const dir = segs.slice(0, i).join("/");
      if (seen.has(dir)) continue;
      seen.add(dir);
      dirs.push(dir);
    }
  }
  let probes = 0;
  for (const dir of dirs) {
    if (probes >= ANCHOR_PROBE_LIMIT) break;
    const candidate = dir === "" ? needle : `${dir}/${needle}`;
    const abs = resolveInside(root, candidate);
    if (!abs) continue;
    probes += 1;
    try {
      if ((await fsp.stat(abs)).isFile()) return candidate;
    } catch {
      // Missing, or the anchor turned out to be a file (`ENOTDIR`): just not this candidate.
    }
  }
  return null;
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

interface PasteUpload {
  handle: fsp.FileHandle;
  /** 写入中的临时文件：`.upload-<id>.part`，收尾时才改名成正式附件名。 */
  tmpAbs: string;
  name: string;
  mimeType: string;
  receivedBytes: number;
}

/** 进程崩了会留下 `.upload-*.part`：超过一天就清掉，别让它们堆在 `.laji/paste/` 里。 */
async function sweepStalePasteUploads(pasteRoot: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(pasteRoot);
  } catch {
    return;
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of entries) {
    if (!name.startsWith(".upload-") || !name.endsWith(".part")) continue;
    const abs = path.join(pasteRoot, name);
    try {
      if ((await fsp.stat(abs)).mtimeMs < cutoff) await fsp.rm(abs, { force: true });
    } catch {
      // 刚被别的窗口收尾或清除：下一轮再算。
    }
  }
}

export class WorkspaceFiles {
  private cache: { root: string; atMs: number; files: string[]; truncated: boolean } | null = null;
  /** 分块上送的粘贴：整份内容从不经过 IPC，主进程只留一个打开的文件句柄。 */
  private readonly pasteUploads = new Map<string, PasteUpload>();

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

  /** Loose reference → real workspace path (see `matchWorkspacePath`). */
  async matchFile(root: string, rel: string): Promise<string | null> {
    const { files } = await this.listFiles(root);
    return matchWorkspacePath(files, rel);
  }

  /**
   * Click resolution for prose references: anchors first, then every on-disk suffix hit.
   *
   * `matchFile` refuses ambiguous references on purpose (opening the wrong file is worse
   * than opening none), but that makes the repeated-layout case unresolvable — projects
   * that write one `rev-1/decision-backlog.md` per session directory always have several.
   * Here the directories the conversation touched decide, and when nothing matches them the
   * most recently written copy wins.
   */
  async matchFileLoose(root: string, rel: string, anchors: readonly string[] = []): Promise<string | null> {
    const anchored = await probeUnderAnchors(root, rel, anchors);
    if (anchored) return anchored;
    const hits = await this.suffixCandidates(root, rel);
    if (hits.length > 0) return hits.length === 1 ? hits[0]! : newestOf(root, hits);
    // Last tier: prose also abbreviates the *middle* of a path (`rev-1/x.md` for
    // `output/sessions/S…/reports/rev-1/x.md`), which no suffix match can bridge.
    const needle = pathNeedle(rel);
    if (!needle || !needle.includes("/")) return null;
    const byName = await this.suffixCandidates(root, path.posix.basename(needle));
    if (byName.length === 0) return null;
    return byName.length === 1 ? byName[0]! : newestOf(root, byName);
  }

  /**
   * Every path ending with `rel`, indexed or not. The index is `.gitignore`-aware and session
   * output — exactly what prose links point at — is usually ignored, so the tree is always
   * walked too (bounded); picking the right copy among them is `matchFileLoose`'s job.
   */
  async suffixCandidates(root: string, rel: string, limit = 20): Promise<string[]> {
    const needle = pathNeedle(rel);
    if (!needle) return [];
    const suffix = `/${needle.toLowerCase()}`;
    const { files } = await this.listFiles(root);
    const out = files.filter((f) => f.toLowerCase().endsWith(suffix)).slice(0, limit);
    const seen = new Set(out);
    for (const found of await this.walkSuffix(root, suffix, limit)) {
      if (seen.has(found)) continue;
      seen.add(found);
      out.push(found);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Bounded recursive scan for names ending with `suffix`; skips generated / dependency dirs. */
  private async walkSuffix(root: string, suffix: string, limit: number): Promise<string[]> {
    const out: string[] = [];
    let visited = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= limit || visited >= LOOSE_WALK_LIMIT) return;
        visited += 1;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (DEFAULT_EXCLUDED_DIRS.has(e.name) || e.name === ".git") continue;
          await walk(abs);
        } else if (e.isFile() && toPosixRelative(root, abs).toLowerCase().endsWith(suffix)) {
          out.push(toPosixRelative(root, abs));
        }
      }
    };
    await walk(root);
    return out;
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

  /**
   * Create an empty file (`wx`, so an existing path is never clobbered) or a directory
   * under `relDir`. Name must be a single path segment. Returns the workspace-relative path.
   */
  async create(root: string, relDir: string, name: string, kind: "file" | "dir"): Promise<{ path: string }> {
    const clean = name.trim();
    if (clean === "" || clean === "." || clean === ".." || /[\\/]/.test(clean)) {
      throw new Error(`invalid name: ${name}`);
    }
    const absDir = resolveInside(root, relDir === "" ? "." : relDir);
    if (!absDir) throw new Error(`path escapes the workspace: ${relDir}`);
    const relTarget = toPosixRelative(root, path.join(absDir, clean));
    const absTarget = resolveInside(root, relTarget);
    if (!absTarget) throw new Error(`path escapes the workspace: ${relDir}/${clean}`);
    if (kind === "dir") await fsp.mkdir(absTarget, { recursive: true });
    else await fsp.writeFile(absTarget, "", { flag: "wx" });
    // The cached flat file list is stale the moment a path appears.
    this.cache = null;
    return { path: relTarget };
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

  /** Write text content back to a workspace file (Ctrl+S in the file panel / Editor
   *  window). The path must resolve inside the workspace and the file must already
   *  exist — the editors only save what `read` returned, never create or enlarge. */
  async write(root: string, rel: string, content: string): Promise<{ path: string }> {
    const normalized = rel.replace(/\\/g, "/");
    const abs = resolveInside(root, normalized);
    if (!abs) throw new Error(`path escapes the workspace: ${rel}`);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error(`not a regular file: ${normalized}`);
    await fsp.writeFile(abs, content, "utf8");
    // The cached flat file list is stale the moment a file changes on disk.
    this.cache = null;
    return { path: normalized };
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
   * 会话登记的外部目录（绝对真实路径），带读写模式。
   *
   * 语义在 `laji-core::declared_roots`：只读条目是读路径的附加根；`mode: "write"`
   * 的条目同时进入写路径与沙箱可写根。文件不存在或不是合法 JSON 时当作没登记。
   */
  async referenceScopes(root: string): Promise<ReferenceDirEntry[]> {
    let text: string;
    try {
      text = await fsp.readFile(path.join(root, ...REFERENCE_DIRS_REL.split("/")), "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    const raw = (parsed as { dirs?: unknown } | null)?.dirs;
    if (!Array.isArray(raw)) return [];
    const entries: ReferenceDirEntry[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        entries.push({ path: item, mode: "read" });
        continue;
      }
      if (item === null || typeof item !== "object") continue;
      const p = (item as { path?: unknown }).path;
      const m = (item as { mode?: unknown }).mode;
      if (typeof p !== "string") continue;
      entries.push({ path: p, mode: m === "write" ? "write" : "read" });
    }
    return this.normalizeReferenceScopes(root, entries);
  }

  /** 只读视图：既有调用方只关心路径。 */
  async referenceDirs(root: string): Promise<string[]> {
    return (await this.referenceScopes(root)).map((d) => d.path);
  }

  /** 覆盖写登记表，返回真正落盘的条目（界面以此为准，不信任自己的入参）。 */
  async setReferenceScopes(root: string, entries: ReferenceDirEntry[]): Promise<ReferenceDirEntry[]> {
    const kept = await this.normalizeReferenceScopes(root, entries);
    const file = path.join(root, ...REFERENCE_DIRS_REL.split("/"));
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, `${JSON.stringify({ dirs: kept }, null, 2)}\n`, "utf8");
    return kept;
  }

  /** 兼容旧调用：只传路径时，已在册的条目保留原模式，新条目默认只读。 */
  async setReferenceDirs(root: string, dirs: string[]): Promise<string[]> {
    const current = await this.referenceScopes(root);
    const next = dirs.map(
      (p): ReferenceDirEntry => current.find((c) => c.path === p) ?? { path: p, mode: "read" },
    );
    return (await this.setReferenceScopes(root, next)).map((d) => d.path);
  }

  /**
   * 落在工作区内的目录不算引用（本来就能访问），其余按出现顺序去重后截到上限。
   * 同一目录登记两次时取更宽的那条（`write` 覆盖 `read`）——静默降级更难排查。
   */
  private async normalizeReferenceScopes(
    root: string,
    entries: ReferenceDirEntry[],
  ): Promise<ReferenceDirEntry[]> {
    const out: ReferenceDirEntry[] = [];
    for (const entry of entries) {
      const abs = await normalizeReferenceDir(entry.path);
      if (abs === null || relPathIfInside(root, abs) !== null) continue;
      const seen = out.find((o) => o.path === abs);
      if (seen) {
        if (entry.mode === "write") seen.mode = "write";
        continue;
      }
      out.push({ path: abs, mode: entry.mode });
      if (out.length >= REFERENCE_DIRS_MAX) break;
    }
    return out;
  }

  /**
   * Persist clipboard / drag-and-drop attachments under `.laji/paste/`, or reuse
   * a path already inside the workspace when `sourcePath` resolves safely.
   */
  async savePaste(root: string, items: SavePasteItemInput[]): Promise<SavePasteResult> {
    if (items.length === 0) return { items: [], directories: [] };
    const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
    await fsp.mkdir(pasteRoot, { recursive: true });
    const out: SavedPasteItem[] = [];
    const directories: string[] = [];
    for (const item of items) {
      const sourcePath = item.sourcePath.trim();
      if (sourcePath !== "") {
        const rel = relPathIfInside(root, sourcePath);
        const absInside = rel === null ? null : resolveInside(root, rel);
        if (rel !== null && absInside !== null && (await isRegularFile(absInside))) {
          out.push({
            path: rel,
            name: path.basename(rel),
            mimeType: item.mimeType,
            binary: await isBinaryFile(absInside),
          });
          continue;
        }
        // 文件夹不是附件：复制不进来，也不应该被复制。它作为「路径」返回，由渲染层
        // 问一句「引用为只读目录」还是「开成工作区」；以前这里会退化成写一个 0 字节附件。
        if (await isDirectoryPath(sourcePath)) {
          if (!directories.includes(sourcePath)) directories.push(sourcePath);
          continue;
        }
        const copied = await copyExternalAttachment(root, pasteRoot, sourcePath, item);
        if (copied) {
          out.push(copied);
          this.cache = null;
          continue;
        }
        // 不是常规文件、也不是目录（设备文件、虚拟路径）：这里不立刻报错。
        // 剪贴板里的「文件」（企业微信等应用的图片、视频卡片）带的常常是读不到的
        // 临时路径或 shell 虚拟路径，渲染层粘贴时已经顺手带了字节，下面退回字节通路。
        if (item.dataBase64 === "") {
          throw new Error(`cannot attach ${item.name || path.basename(sourcePath)}: not a readable file`);
        }
      }
      const bytes = Buffer.from(item.dataBase64, "base64");
      if (bytes.length > PASTE_MAX_BYTES) {
        // 提示要能指导用户：这条路只走内存字节，超过上限只能改成从文件管理器拖入。
        throw new Error(
          `cannot attach ${item.name || "pasted file"}: ${formatBytes(bytes.length)} exceeds the ${formatBytes(PASTE_MAX_BYTES)} paste limit, drag the file in instead`,
        );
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
    return { items: out, directories };
  }

  /**
   * 剪贴板位图落盘：字节由 IPC 层从系统粘贴板读出后传进来（见 `clipboard-image.ts`）。
   *
   * 企业微信 / 微信 / 浏览器拷出来的图，交给渲染进程的只是一个临时文件路径，那个文件在
   * 复制动作结束后就删了（读的时候炸成 `NotReadableError`），但位图本身还在粘贴板上。
   * 这里绕开文件系统直接写，是粘贴附件最后一条能救回来的路。
   *
   * 返回 `null` = 没有可用位图（空 / 超过上限），由调用方给可操作的中文提示。
   */
  async saveClipboardImage(
    root: string,
    bytes: Buffer,
    input: { name: string; mimeType: string } = { name: "clipboard.png", mimeType: "image/png" },
  ): Promise<SavedPasteItem | null> {
    if (bytes.length === 0 || bytes.length > PASTE_MAX_BYTES) return null;
    const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
    await fsp.mkdir(pasteRoot, { recursive: true });
    const abs = uniquePastePath(pasteRoot, sanitizePasteName(input.name));
    await fsp.writeFile(abs, bytes);
    this.cache = null;
    return {
      path: toPosixRelative(root, abs),
      name: path.basename(abs),
      mimeType: input.mimeType,
      binary: true,
    };
  }

  /**
   * 大文件粘贴的起点：开一个临时文件，后续由 `appendPasteUpload` 逐块写入。
   * 一次性 base64 传输要让整份内容在渲染层与主进程各驻留一次，企业微信会话里
   * 拷出来的图片 / 视频轻易超过那个量级，分块写盘才是稳的。
   */
  async beginPasteUpload(root: string, input: { name: string; mimeType: string }): Promise<{ uploadId: string }> {
    const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
    await fsp.mkdir(pasteRoot, { recursive: true });
    await sweepStalePasteUploads(pasteRoot);
    const uploadId = randomUUID();
    const tmpAbs = path.join(pasteRoot, `.upload-${uploadId}.part`);
    const handle = await fsp.open(tmpAbs, "w");
    this.pasteUploads.set(uploadId, { handle, tmpAbs, name: input.name, mimeType: input.mimeType, receivedBytes: 0 });
    return { uploadId };
  }

  async appendPasteUpload(uploadId: string, dataBase64: string): Promise<{ receivedBytes: number }> {
    const upload = this.pasteUploads.get(uploadId);
    if (!upload) throw new Error("unknown paste upload (finished or cancelled)");
    const bytes = Buffer.from(dataBase64, "base64");
    const receivedBytes = upload.receivedBytes + bytes.length;
    if (receivedBytes > PASTE_UPLOAD_MAX_BYTES) {
      await this.abortPasteUpload(uploadId);
      throw new Error(
        `cannot attach ${upload.name || "pasted file"}: exceeds the ${formatBytes(PASTE_UPLOAD_MAX_BYTES)} attachment limit`,
      );
    }
    await upload.handle.write(bytes);
    upload.receivedBytes = receivedBytes;
    return { receivedBytes };
  }

  /** 收尾：关句柄、改名进 `.laji/paste/`（与直接写字节的命名规则一致）。 */
  async finishPasteUpload(root: string, uploadId: string): Promise<SavedPasteItem> {
    const upload = this.pasteUploads.get(uploadId);
    this.pasteUploads.delete(uploadId);
    if (!upload) throw new Error("unknown paste upload (finished or cancelled)");
    await upload.handle.close();
    const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
    const abs = uniquePastePath(pasteRoot, sanitizePasteName(upload.name));
    await fsp.rename(upload.tmpAbs, abs);
    this.cache = null;
    return {
      path: toPosixRelative(root, abs),
      name: path.basename(abs),
      mimeType: upload.mimeType,
      binary: await isBinaryFile(abs),
    };
  }

  /** 中途失败时清掉临时文件；渲染层在 `finally` 里调用。 */
  async abortPasteUpload(uploadId: string): Promise<boolean> {
    const upload = this.pasteUploads.get(uploadId);
    if (!upload) return false;
    this.pasteUploads.delete(uploadId);
    await upload.handle.close().catch(() => {});
    await fsp.rm(upload.tmpAbs, { force: true }).catch(() => {});
    return true;
  }

}

function relPathIfInside(root: string, absOrRel: string): string | null {
  const abs = path.isAbsolute(absOrRel) ? path.normalize(absOrRel) : resolveInside(root, absOrRel);
  if (!abs) return null;
  const rel = path.relative(root, abs);
  // 拖入的是工作区外的文件时 `path.relative` 会给出 `..\…`（跨盘符则是绝对路径）；
  // 这里必须挡住，否则附件会引用到工作区以外的任意文件。
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return toPosixRelative(root, abs);
}

/**
 * 把工作区外的拖入 / 粘贴文件接进 `.laji/paste/`。走文件系统而不是 base64：
 * 整份内容塞进 IPC 对拖入的大文件既慢又会被 `PASTE_MAX_BYTES` 拒绝。
 *
 * 优先 CoW 克隆（APFS 的 `clonefile` / Linux 的 `reflink`）：瞬间完成、不占第二份
 * 数据块，而且与源文件完全独立——企业微信清理缓存、用户改源文件都不影响附件。
 * 不支持的文件系统（NTFS、exFAT、跨卷）由 Node 自己退回真复制，行为不变。
 * 不用硬链接：链接会让附件跟着源文件一起变，粘贴的语义是“拿走一份”。
 */
async function copyExternalAttachment(
  root: string,
  pasteRoot: string,
  sourcePath: string,
  item: SavePasteItemInput,
): Promise<SavedPasteItem | null> {
  try {
    const stat = await fsp.stat(sourcePath);
    if (!stat.isFile()) return null;
    const abs = uniquePastePath(pasteRoot, sanitizePasteName(item.name || path.basename(sourcePath)));
    await cloneOrCopy(sourcePath, abs);
    const rel = toPosixRelative(root, abs);
    return {
      path: rel,
      name: path.basename(abs),
      mimeType: item.mimeType || mimeFromPath(rel),
      binary: await isBinaryFile(abs),
    };
  } catch {
    return null;
  }
}

/**
 * 零拷贝优先：APFS 的 `clonefile` / btrfs·XFS 的 reflink 让目标与源共享数据块——
 * 粘一个 300MB 的视频不占第二份空间，而且与源文件**完全隔离**（源被改写或被清理
 * 都不影响附件，这正是硬链接做不到的）。
 *
 * 实测（macOS 26 / Node 22）：Node 的 `COPYFILE_FICLONE` 在这台机器上退回真复制
 * （256MB 文件占满 256MB），而 `cp -c` 是 0KB，所以先走系统工具，再退回 Node 复制。
 * Windows 的 NTFS 没有通用 CoW 克隆，直接复制。
 */
async function cloneOrCopy(src: string, dst: string): Promise<void> {
  if (process.platform !== "win32") {
    const flags = process.platform === "darwin" ? ["-c"] : ["--reflink=auto"];
    const cloned = await new Promise<boolean>((resolve) => {
      execFile("cp", [...flags, src, dst], { timeout: 120_000, windowsHide: true }, (err) =>
        resolve(err === null),
      );
    });
    if (cloned) return;
    // 不是 clone 失败就一定是错：跳盘、旧版 coreutils 都会这样，下面自己复制。
    await fsp.rm(dst, { force: true }).catch(() => {});
  }
  await fsp.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
}

/** Longest paste file name we write (bytes, not chars): macOS allows 255 per path component. */
const PASTE_NAME_MAX_BYTES = 180;

/**
 * Keep the user's own script in the name. `\w` only matches ASCII, so a 中文 file name used to
 * land in `.laji/paste/` as `____.png` and the composer chip showed exactly that. Only what
 * really cannot be a file name is replaced: path separators, control chars and the Windows
 * reserved punctuation `< > : " | ? *`.
 */
function sanitizePasteName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[^\p{L}\p{N}\p{M}._()+@,\- ]/gu, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "");
  return truncatePasteName(cleaned === "" ? "paste.bin" : cleaned);
}

/** Byte-wise cut that keeps the extension: 180 个汉字的 stem 会超出文件系统单段上限。 */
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

/**
 * Most recently written candidate. Repeated layouts make a suffix match ambiguous; the copy
 * the user is looking at is the one that was just produced, which is also the newest on disk.
 */
async function newestOf(root: string, rels: readonly string[]): Promise<string | null> {
  let best: { rel: string; mtimeMs: number } | null = null;
  for (const rel of rels.slice(0, 50)) {
    const abs = resolveInside(root, rel);
    if (!abs) continue;
    try {
      const stat = await fsp.stat(abs);
      if (!stat.isFile()) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) best = { rel, mtimeMs: stat.mtimeMs };
    } catch {
      // Gone between listing and stat: just not a candidate.
    }
  }
  return best?.rel ?? rels[0] ?? null;
}

async function isRegularFile(abs: string): Promise<boolean> {
  try {
    return (await fsp.stat(abs)).isFile();
  } catch {
    return false;
  }
}

async function isDirectoryPath(abs: string): Promise<boolean> {
  try {
    return (await fsp.stat(abs)).isDirectory();
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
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
