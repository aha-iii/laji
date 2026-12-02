// Remote SkillHub catalog — fetch index.json, cache locally, download skill packs on install.
//
// Catalog URL resolution (first match):
//   1. NERVE_SKILLHUB_CATALOG_URL
//   2. Dev: file://…/LAJI_DEV_REPO/packs/skillhub/index.json
//   3. Packaged: https://raw.githubusercontent.com/laji/skills/main/index.json

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { SkillHubRemoteStatus, SkillMarketEntry } from "../shared/desktop-messages";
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

export function skillHubPackCacheDir(id: string, version: string): string {
  return path.join(skillHubCacheDir(), "packs", id, version);
}

export interface SkillHubOptions {
  appRoot: string;
  packaged: boolean;
}

export class SkillHub {
  private installPlans = new Map<string, CatalogInstallSpec>();

  constructor(private readonly opts: SkillHubOptions) {}

  catalogUrl(): string {
    const env = process.env.NERVE_SKILLHUB_CATALOG_URL?.trim();
    if (env) return env;

    const repo = process.env.LAJI_DEV_REPO?.trim();
    if (repo && !this.opts.packaged) {
      const local = path.join(repo, "packs", "skillhub", "index.json");
      if (fs.existsSync(local)) return pathToFileURL(local).href;
    }

    if (this.opts.packaged) {
      const bundled = path.join(process.resourcesPath, "packs", "skillhub", "index.json");
      if (fs.existsSync(bundled)) return pathToFileURL(bundled).href;
    }

    const walkRoot = this.opts.appRoot;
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

  /** Fetch remote catalog; returns parsed entries and hub status for UI. */
  async loadCatalog(refresh: boolean): Promise<{ status: SkillHubRemoteStatus; entries: SkillMarketEntry[] }> {
    const url = this.catalogUrl();
    this.installPlans.clear();

    let doc: CatalogDoc | null = null;
    let fromCache = false;
    let fetchedAt: string | null = null;
    let error: string | null = null;

    const cached = readCachedCatalog();
    const cacheFresh =
      cached !== null && cached.url === url && Date.now() - Date.parse(cached.fetchedAt) < SKILLHUB_CATALOG_TTL_MS;

    if (!refresh && cacheFresh && cached) {
      doc = cached.doc;
      fromCache = true;
      fetchedAt = cached.fetchedAt;
    } else {
      try {
        const text = await fetchCatalogText(url);
        doc = parseCatalogDoc(text);
        fetchedAt = new Date().toISOString();
        writeCachedCatalog({ url, fetchedAt, doc });
        fromCache = false;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (cached?.url === url) {
          doc = cached.doc;
          fromCache = true;
          fetchedAt = cached.fetchedAt;
        } else if (url.startsWith("file:")) {
          // file URL should not fail when present; rethrow message already set
        } else {
          const fileFallback = resolveBundledCatalogFile(this.opts);
          if (fileFallback) {
            try {
              doc = parseCatalogDoc(fs.readFileSync(fileFallback, "utf8"));
              fetchedAt = new Date().toISOString();
              fromCache = true;
              error = `${error}; using bundled catalog fallback`;
            } catch {
              // keep error
            }
          }
        }
      }
    }

    const entries = doc ? catalogToMarketEntries(doc, this.installPlans) : [];

    const isFileCatalog = url.startsWith("file:");
    const status: SkillHubRemoteStatus = {
      url,
      ok: doc !== null && (isFileCatalog || !error || fromCache),
      fetchedAt,
      fromCache,
      error,
      skillCount: entries.length,
    };

    return { status, entries };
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

function readCachedCatalog(): CachedCatalog | null {
  const file = skillHubCatalogCachePath();
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as CachedCatalog;
  } catch {
    return null;
  }
}

function writeCachedCatalog(doc: CachedCatalog): void {
  const dir = skillHubCacheDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = skillHubCatalogCachePath();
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

function catalogToMarketEntries(doc: CatalogDoc, plans: Map<string, CatalogInstallSpec>): SkillMarketEntry[] {
  const out: SkillMarketEntry[] = [];
  for (const row of doc.skills) {
    if (!row.id || !row.name) continue;
    plans.set(row.id, row.install ?? { type: "bundled" });
    out.push({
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
    });
  }
  return out;
}

async function downloadRawPack(spec: RawInstallSpec, destDir: string): Promise<void> {
  const base = spec.baseUrl.replace(/\/+$/, "");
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
