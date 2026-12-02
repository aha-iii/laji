// PluginHub catalog — `packs/pluginhub/index.json` + bundled packs merge.

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import type { PluginHubRemoteStatus, PluginMarketEntry } from "../shared/desktop-messages";
import { bundledEntryFromPack, listBundledPluginPacks, pluginPackCandidates } from "./plugin-market";
import { pluginHubCacheDir } from "./laji-paths";

export { pluginHubCacheDir } from "./laji-paths";

export const DEFAULT_PLUGINHUB_CATALOG_URL =
  "https://raw.githubusercontent.com/laji/plugins/main/pluginhub/index.json";

export const PLUGINHUB_CATALOG_TTL_MS = 60 * 60 * 1000;

interface CatalogInstallSpec {
  type: "bundled" | "github" | "raw";
  owner?: string;
  repo?: string;
  ref?: string;
  path?: string;
  baseUrl?: string;
  files?: string[];
  fallback?: "bundled";
}

interface CatalogPluginRow {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  kind?: string[];
  trust?: PluginMarketEntry["trust"];
  featured?: boolean;
  publisher?: string;
  permissions?: string[];
  downloads?: number;
  homepage?: string;
  install: CatalogInstallSpec;
}

interface CatalogDoc {
  version: number;
  updated_at?: string;
  plugins: CatalogPluginRow[];
}

interface CachedCatalog {
  url: string;
  fetchedAt: string;
  doc: CatalogDoc;
}

export function pluginHubCatalogCachePath(): string {
  return path.join(pluginHubCacheDir(), "catalog.json");
}

export interface PluginHubOptions {
  appRoot: string;
  packaged: boolean;
}

export class PluginHub {
  private installPlans = new Map<string, CatalogInstallSpec>();

  constructor(private readonly opts: PluginHubOptions) {}

  catalogUrl(): string {
    const env = process.env.NERVE_PLUGINHUB_CATALOG_URL?.trim();
    if (env) return env;

    const repo = process.env.LAJI_DEV_REPO?.trim();
    if (repo && !this.opts.packaged) {
      const local = path.join(repo, "packs", "pluginhub", "index.json");
      if (fs.existsSync(local)) return pathToFileURL(local).href;
    }

    if (this.opts.packaged) {
      const bundled = path.join(process.resourcesPath, "packs", "pluginhub", "index.json");
      if (fs.existsSync(bundled)) return pathToFileURL(bundled).href;
    }

    let dir = this.opts.appRoot;
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, "packs", "pluginhub", "index.json");
      if (fs.existsSync(candidate)) return pathToFileURL(candidate).href;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    return DEFAULT_PLUGINHUB_CATALOG_URL;
  }

  async loadCatalog(refresh: boolean): Promise<{ entries: PluginMarketEntry[]; status: PluginHubRemoteStatus }> {
    const url = this.catalogUrl();
    const status: PluginHubRemoteStatus = {
      url,
      ok: false,
      fetchedAt: null,
      fromCache: false,
      error: null,
      pluginCount: 0,
    };

    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundledPacks = listBundledPluginPacks(roots);

    let doc: CatalogDoc | null = null;
    const cachePath = pluginHubCatalogCachePath();

    if (!refresh && fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf8")) as CachedCatalog;
        if (cached.url === url && Date.now() - Date.parse(cached.fetchedAt) < PLUGINHUB_CATALOG_TTL_MS) {
          doc = cached.doc;
          status.fromCache = true;
          status.fetchedAt = cached.fetchedAt;
          status.ok = true;
        }
      } catch {
        /* refetch */
      }
    }

    if (doc === null) {
      try {
        doc = await this.fetchCatalog(url);
        status.ok = true;
        status.fetchedAt = new Date().toISOString();
        fs.mkdirSync(pluginHubCacheDir(), { recursive: true });
        fs.writeFileSync(cachePath, JSON.stringify({ url, fetchedAt: status.fetchedAt, doc }), "utf8");
      } catch (e) {
        status.error = e instanceof Error ? e.message : String(e);
        if (fs.existsSync(cachePath)) {
          try {
            doc = (JSON.parse(fs.readFileSync(cachePath, "utf8")) as CachedCatalog).doc;
            status.fromCache = true;
            status.ok = true;
          } catch {
            doc = { version: 1, plugins: [] };
          }
        } else {
          doc = { version: 1, plugins: [] };
        }
      }
    }

    this.installPlans.clear();
    const entries: PluginMarketEntry[] = [];
    for (const row of doc.plugins) {
      this.installPlans.set(row.id, row.install);
      const pack = bundledPacks.get(row.id);
      if (pack) {
        entries.push(
          bundledEntryFromPack(row.id, pack, {
            name: row.name,
            description: row.description,
            category: row.category,
            version: row.version,
            kind: row.kind,
            trust: row.trust,
            featured: row.featured,
            publisher: row.publisher,
            permissions: row.permissions,
            downloads: row.downloads,
            homepage: row.homepage,
            catalog: "bundled",
          }),
        );
      } else {
        entries.push({
          id: row.id,
          name: row.name,
          description: row.description,
          version: row.version,
          category: row.category,
          kind: row.kind ?? ["bundle"],
          trust: row.trust ?? "L0",
          featured: row.featured ?? false,
          publisher: row.publisher ?? "",
          permissions: row.permissions ?? [],
          catalog: url.startsWith("file:") ? "bundled" : "remote",
          dir: "",
          downloads: row.downloads ?? 0,
          homepage: row.homepage ?? "",
        });
      }
    }

    for (const [id, pack] of bundledPacks) {
      if (entries.some((e) => e.id === id)) continue;
      entries.push(bundledEntryFromPack(id, pack));
    }

    status.pluginCount = entries.length;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { entries, status };
  }

  getInstallSpec(id: string): CatalogInstallSpec | undefined {
    return this.installPlans.get(id);
  }

  resolveBundledDir(id: string, bundledById: Map<string, { dir: string; manifestPath: string }>): string | null {
    const spec = this.installPlans.get(id);
    if (spec?.type === "bundled" || spec === undefined) {
      return bundledById.get(id)?.dir ?? null;
    }
    if (spec.fallback === "bundled") return bundledById.get(id)?.dir ?? null;
    return bundledById.get(id)?.dir ?? null;
  }

  private async fetchCatalog(url: string): Promise<CatalogDoc> {
    if (url.startsWith("file:")) {
      const p = fileURLToPath(url);
      return JSON.parse(fs.readFileSync(p, "utf8")) as CatalogDoc;
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as CatalogDoc;
  }
}

export function mergePluginCatalogKind(
  bundledCount: number,
  remoteCount: number,
): "bundled" | "remote" | "mixed" {
  if (remoteCount === 0) return "bundled";
  if (bundledCount === 0) return "remote";
  return "mixed";
}
