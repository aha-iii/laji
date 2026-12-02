// Remote SkillHub catalog — fetch index.json, cache locally, download skill packs on install.
//
// Catalog URL resolution for the built-in official source (first match):
//   1. NERVE_SKILLHUB_CATALOG_URL
//   2. Dev: file://…/LAJI_DEV_REPO/packs/skillhub/index.json
//   3. Packaged: https://raw.githubusercontent.com/laji/skills/main/index.json
//
// Multi-source: users can register additional sources (team mirrors, pure-local
// directories) in `~/.laji/skillhub/sources.json`. Sources merge in list order —
// the first source that declares a skill id wins; the official source is always
// appended last as the fallback.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  SkillHubRemoteStatus,
  SkillHubSource,
  SkillHubSourceStatus,
  SkillMarketEntry,
} from "../shared/desktop-messages";
import { parseSkill } from "../shared/skill-format";
import { skillHubCacheDir } from "./laji-paths";

export { skillHubCacheDir } from "./laji-paths";

/** Default public SkillHub catalog (index.json in laji/skills repo). */
export const DEFAULT_SKILLHUB_CATALOG_URL =
  "https://raw.githubusercontent.com/laji/skills/main/index.json";

/** Cached catalog TTL (milliseconds). 0 = always re-fetch when refresh=true only. */
export const SKILLHUB_CATALOG_TTL_MS = 60 * 60 * 1000;

interface RawInstallSpec {
  type: "raw";
  baseUrl: string;
  files: string[];
  fallback?: "bundled";
}

interface GithubInstallSpec {
  type: "github";
  owner: string;
  repo: string;
  ref: string;
  path: string;
  fallback?: "bundled";
}

interface BundledInstallSpec {
  type: "bundled";
}

type CatalogInstallSpec = RawInstallSpec | GithubInstallSpec | BundledInstallSpec;

interface CatalogSkillRow {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  homepage?: string;
  downloads?: number;
  rating?: number;
  publisher?: string;
  featured?: boolean;
  install: CatalogInstallSpec;
}

interface CatalogDoc {
  version: number;
  updatedAt?: string;
  skills: CatalogSkillRow[];
}

interface CachedCatalog {
  url: string;
  fetchedAt: string;
  doc: CatalogDoc;
}

/** Per-entry install resolution stored beside market rows (main process only). */
export interface SkillMarketInstallPlan {
  id: string;
  spec: CatalogInstallSpec;
}

export function skillHubCatalogCachePath(): string {
  return path.join(skillHubCacheDir(), "catalog.json");
}

/** Per-URL catalog cache: parallel sources must not thrash one shared cache file. */
export function skillHubCatalogCachePathFor(url: string): string {
  const hash = createHash("sha1").update(url).digest("hex").slice(0, 12);
  return path.join(skillHubCacheDir(), "catalogs", `${hash}.json`);
}

/** User-registered sources (team mirrors, local dirs). Official source is implicit. */
export function skillHubSourcesPath(): string {
  return path.join(skillHubCacheDir(), "sources.json");
}

export const OFFICIAL_SOURCE_NAME = "SkillHub";

function readSourcesFile(): SkillHubSource[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(skillHubSourcesPath(), "utf8")) as {
      sources?: { name?: unknown; url?: unknown; enabled?: unknown }[];
    };
    const out: SkillHubSource[] = [];
    const seen = new Set<string>();
    for (const row of parsed.sources ?? []) {
      if (typeof row.name !== "string" || typeof row.url !== "string") continue;
      if (!row.name.trim() || !row.url.trim()) continue;
      const url = row.url.trim();
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ name: row.name.trim(), url, enabled: row.enabled !== false });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Effective source list: user sources first (list order = priority), then the
 * official source appended as fallback. Deduped by URL so a saved row pointing
 * at the official catalog does not double-load.
 */
export function listSkillHubSources(opts: { appRoot: string; packaged: boolean }): SkillHubSource[] {
  const officialUrl = resolveDefaultCatalogUrl(opts);
  const sources = readSourcesFile().filter((s) => s.url !== officialUrl);
  sources.push({ name: OFFICIAL_SOURCE_NAME, url: officialUrl, enabled: true, builtin: true });
  return sources;
}

/** Persist user sources; the official source stays implicit and needs no row. */
export function writeSkillHubSources(sources: SkillHubSource[]): void {
  const dir = skillHubCacheDir();
  fs.mkdirSync(dir, { recursive: true });
  const rows = sources
    .filter((s) => !s.builtin && s.name.trim() !== "" && s.url.trim() !== "")
    .map((s) => ({ name: s.name.trim(), url: s.url.trim(), enabled: s.enabled !== false }));
  const tmp = `${skillHubSourcesPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, sources: rows }, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, skillHubSourcesPath());
}

export function skillHubPackCacheDir(id: string, version: string): string {
  return path.join(skillHubCacheDir(), "packs", id, version);
}

export interface SkillHubOptions {
  appRoot: string;
  packaged: boolean;
}

export function resolveDefaultCatalogUrl(opts: SkillHubOptions): string {
  const env = process.env.NERVE_SKILLHUB_CATALOG_URL?.trim();
  if (env) return env;

  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo && !opts.packaged) {
    const local = path.join(repo, "packs", "skillhub", "index.json");
    if (fs.existsSync(local)) return pathToFileURL(local).href;
  }

  // Packaged builds always read the remote catalog: the copy inside `resources`
  // is a build-day snapshot, and preferring it pinned the skill market to
  // whatever versions that one installer shipped. Offline installs still get
  // the bundled copy through the fallback in `loadOneSource`.
  if (opts.packaged) return DEFAULT_SKILLHUB_CATALOG_URL;

  const walkRoot = opts.appRoot;
  let dir = walkRoot;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "packs", "skillhub", "index.json");
    if (fs.existsSync(candidate)) return pathToFileURL(candidate).href;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return DEFAULT_SKILLHUB_CATALOG_URL;
}

export class SkillHub {
  private installPlans = new Map<string, CatalogInstallSpec>();

  constructor(private readonly opts: SkillHubOptions) {}

/** Fetch remote catalog; returns parsed entries and hub status for UI. */
async loadCatalog(refresh: boolean): Promise<{ status: SkillHubRemoteStatus; entries: SkillMarketEntry[] }> {
    this.installPlans.clear();

    const sources = listSkillHubSources(this.opts).filter((s) => s.enabled);
    const statuses: SkillHubSourceStatus[] = [];
    const byId = new Map<string, SkillMarketEntry>();

    for (const source of sources) {
      const loaded = await this.loadOneSource(source, refresh);
      statuses.push({
        name: source.name,
        url: source.url,
        ok: loaded.doc !== null,
        fromCache: loaded.fromCache,
        error: loaded.error,
        skillCount: loaded.doc ? loaded.doc.skills.length : 0,
        fetchedAt: loaded.fetchedAt,
      });
      if (!loaded.doc) continue;
      for (const row of loaded.doc.skills) {
        if (!row.id || !row.name) continue;
        // List order is priority: the first source declaring an id wins.
        if (byId.has(row.id)) continue;
        this.installPlans.set(row.id, row.install ?? { type: "bundled" });
        byId.set(row.id, {
          id: row.id,
          name: row.name,
          description: row.description ?? "",
          category: row.category ?? "general",
          version: row.version ?? "1.0.0",
          path: "",
          dir: "",
          catalog: "remote",
          downloads: row.downloads ?? 0,
          rating: row.rating ?? 0,
          homepage: row.homepage ?? "",
          publisher: row.publisher,
          featured: row.featured,
          source: source.name,
        });
      }
    }

    const entries = Array.from(byId.values());

    // Top-level status keeps the shape the UI already renders (first source),
    // with the full per-source breakdown attached for the sources dialog.
    const first = statuses[0];
    const status: SkillHubRemoteStatus = {
      url: first?.url ?? DEFAULT_SKILLHUB_CATALOG_URL,
      ok: statuses.length === 0 || statuses.some((s) => s.ok || s.fromCache),
      fetchedAt: first?.fetchedAt ?? null,
      fromCache: statuses.length > 0 && statuses.every((s) => s.fromCache),
      error: statuses
        .filter((s) => s.error)
        .map((s) => `${s.name}: ${s.error}`)
        .join("; ") || null,
      skillCount: entries.length,
      sources: statuses,
    };

    return { status, entries };
  }

  /** Load a single source: fresh fetch with per-URL cache and offline fallback. */
  private async loadOneSource(
    source: SkillHubSource,
    refresh: boolean,
  ): Promise<{ doc: CatalogDoc | null; fromCache: boolean; fetchedAt: string | null; error: string | null }> {
    const cached = readCachedCatalogFor(source.url);
    const cacheFresh =
      cached !== null && Date.now() - Date.parse(cached.fetchedAt) < SKILLHUB_CATALOG_TTL_MS;

    if (!refresh && cacheFresh && cached) {
      return { doc: cached.doc, fromCache: true, fetchedAt: cached.fetchedAt, error: null };
    }

    try {
      const text = await fetchCatalogText(source.url);
      const doc = parseCatalogDoc(text);
      const fetchedAt = new Date().toISOString();
      writeCachedCatalogFor(source.url, { url: source.url, fetchedAt, doc });
      return { doc, fromCache: false, fetchedAt, error: null };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (cached) {
        return { doc: cached.doc, fromCache: true, fetchedAt: cached.fetchedAt, error };
      }
      if (source.builtin && !source.url.startsWith("file:")) {
        // Official source offline and never cached: fall back to the catalog bundled
        // with the app so a fresh install behind a firewall still lists skills.
        const fileFallback = resolveBundledCatalogFile(this.opts);
        if (fileFallback) {
          try {
            return {
              doc: parseCatalogDoc(fs.readFileSync(fileFallback, "utf8")),
              fromCache: true,
              fetchedAt: new Date().toISOString(),
              error: `${error}; using bundled catalog fallback`,
            };
          } catch {
            // keep error
          }
        }
      }
      return { doc: null, fromCache: false, fetchedAt: null, error };
    }
  }

  getInstallSpec(id: string): CatalogInstallSpec | undefined {
    return this.installPlans.get(id);
  }

  /** Download or resolve a skill pack directory ready for copySkillPack(). */
  async materializePack(
    id: string,
    spec: CatalogInstallSpec | undefined,
    bundledById: Map<string, SkillMarketEntry>,
  ): Promise<string> {
    const bundled = bundledById.get(id);
    const plan = spec ?? (bundled ? ({ type: "bundled" } satisfies BundledInstallSpec) : undefined);
    if (!plan) throw new Error(`skill install plan not found: ${id}`);

    if (plan.type === "bundled") {
      if (!bundled?.dir) throw new Error(`bundled skill not found: ${id}`);
      return bundled.dir;
    }

    const version = bundled?.version ?? "1.0.0";
    const cacheDir = skillHubPackCacheDir(id, version);
    const skillPath = path.join(cacheDir, "SKILL.md");
    if (fs.existsSync(skillPath)) return cacheDir;

    fs.mkdirSync(cacheDir, { recursive: true });

    try {
      if (plan.type === "raw") {
        await downloadRawPack(plan, cacheDir);
      } else {
        await downloadGithubPack(plan, cacheDir);
      }
    } catch (e) {
      if (plan.fallback === "bundled" && bundled?.dir) {
        return bundled.dir;
      }
      throw e;
    }

    if (!fs.existsSync(skillPath)) {
      if (plan.fallback === "bundled" && bundled?.dir) return bundled.dir;
      throw new Error(`downloaded skill missing SKILL.md: ${id}`);
    }

    return cacheDir;
  }
}

/** Merge bundled + remote; remote metadata wins, install uses remote plan when present. */
export function mergeMarketEntries(bundled: SkillMarketEntry[], remote: SkillMarketEntry[]): SkillMarketEntry[] {
  const byId = new Map<string, SkillMarketEntry>();
  for (const entry of bundled) byId.set(entry.id, entry);
  for (const entry of remote) {
    const prev = byId.get(entry.id);
    byId.set(entry.id, {
      ...prev,
      ...entry,
      catalog: "remote",
      // Keep local dir/path when remote row has no filesystem location (install uses hub cache).
      dir: prev?.dir ?? entry.dir,
      path: prev?.path ?? entry.path,
    });
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function marketCatalogKind(bundled: SkillMarketEntry[], remote: SkillMarketEntry[]): "bundled" | "remote" | "mixed" {
  if (remote.length === 0) return "bundled";
  if (bundled.length === 0) return "remote";
  return "mixed";
}

function resolveBundledCatalogFile(opts: SkillHubOptions): string | null {
  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo) {
    const p = path.join(repo, "packs", "skillhub", "index.json");
    if (fs.existsSync(p)) return p;
  }
  if (opts.packaged) {
    const p = path.join(process.resourcesPath, "packs", "skillhub", "index.json");
    if (fs.existsSync(p)) return p;
  }
  let dir = opts.appRoot;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "packs", "skillhub", "index.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readCachedCatalogFor(url: string): CachedCatalog | null {
  for (const file of [skillHubCatalogCachePathFor(url), skillHubCatalogCachePath()]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CachedCatalog;
      if (parsed.url === url && parsed.doc) return parsed;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function writeCachedCatalogFor(url: string, doc: CachedCatalog): void {
  const file = skillHubCatalogCachePathFor(url);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

async function fetchCatalogText(url: string): Promise<string> {
  if (url.startsWith("file:")) {
    return fs.readFileSync(fileURLToPath(url), "utf8");
  }
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "laji-desktop" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`catalog HTTP ${res.status}: ${url}`);
  return res.text();
}

export function parseCatalogDoc(text: string): CatalogDoc {
  const parsed = JSON.parse(text) as Partial<CatalogDoc>;
  if (!parsed.skills || !Array.isArray(parsed.skills)) {
    throw new Error("invalid skillhub catalog: missing skills array");
  }
  return {
    version: parsed.version ?? 1,
    updatedAt: parsed.updatedAt,
    skills: parsed.skills as CatalogSkillRow[],
  };
}

async function downloadRawPack(spec: RawInstallSpec, destDir: string): Promise<void> {
  const base = spec.baseUrl.replace(/\/+$/, "");
  // Local directory source: copy straight off disk — no network, works offline.
  if (spec.baseUrl.startsWith("file:")) {
    const baseDir = fileURLToPath(spec.baseUrl);
    for (const file of spec.files) {
      const dest = path.join(destDir, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(baseDir, file.replace(/^\/+/, "")), dest);
    }
    return;
  }
  for (const file of spec.files) {
    const url = `${base}/${file.replace(/^\/+/, "")}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "laji-desktop" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`download failed HTTP ${res.status}: ${url}`);
    const text = await res.text();
    const dest = path.join(destDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text, { mode: 0o644 });
  }
}

interface GithubContentRow {
  type: "file" | "dir";
  name: string;
  path: string;
  download_url: string | null;
}

async function downloadGithubPack(spec: GithubInstallSpec, destDir: string): Promise<void> {
  await downloadGithubDir(spec.owner, spec.repo, spec.ref, spec.path, destDir);
}

async function downloadGithubDir(
  owner: string,
  repo: string,
  ref: string,
  dirPath: string,
  destDir: string,
): Promise<void> {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${dirPath.replace(/^\/+/, "")}?ref=${encodeURIComponent(ref)}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "laji-desktop",
      ...(process.env.NERVE_GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.NERVE_GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`github contents HTTP ${res.status}: ${dirPath}`);
  const rows = (await res.json()) as GithubContentRow | GithubContentRow[];
  const list = Array.isArray(rows) ? rows : [rows];
  for (const row of list) {
    if (row.type === "file" && row.download_url) {
      const fileRes = await fetch(row.download_url, { signal: AbortSignal.timeout(30_000) });
      if (!fileRes.ok) throw new Error(`github file HTTP ${fileRes.status}: ${row.path}`);
      const text = await fileRes.text();
      const rel = row.path.startsWith(dirPath) ? row.path.slice(dirPath.length).replace(/^\/+/, "") : row.name;
      const dest = path.join(destDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text, { mode: 0o644 });
    } else if (row.type === "dir") {
      await downloadGithubDir(owner, repo, ref, row.path, path.join(destDir, row.name));
    }
  }
}

/** Validate remote row description against SKILL.md when materialized (optional sanity check). */
export function validateSkillName(dir: string, expectedId: string): string {
  const skillPath = path.join(dir, "SKILL.md");
  const raw = fs.readFileSync(skillPath, "utf8");
  const parsed = parseSkill(raw);
  const name = parsed.front.name || expectedId;
  return name;
}
