// PluginHub catalog — `packs/pluginhub/index.json` + bundled packs merge.
//
// Multi-source: users can register additional catalog sources (team mirrors,
// pure-local directories) in `~/.laji/pluginhub/sources.json`. Sources merge in
// list order — the first source that declares a plugin id wins; the official
// source is always appended last as the fallback.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import type {
  PluginHubRemoteStatus,
  PluginHubSource,
  PluginHubSourceStatus,
  PluginMarketEntry,
} from "../shared/desktop-messages";
import { bundledEntryFromPack, listBundledPluginPacks, pluginPackCandidates } from "./plugin-market";
import type { RemoteInstallPlan } from "./plugin-remote";
import { isValidPluginId } from "../shared/plugin-asset-path";
import {
  currentPluginPlatform,
  declaredPlatforms,
  pickPlatformAsset,
  type PluginPlatformKey,
} from "../shared/plugin-platform";
import { pluginHubCacheDir } from "./laji-paths";
import { readHubProbes } from "./plugin-remote";

export { pluginHubCacheDir } from "./laji-paths";

export const DEFAULT_PLUGINHUB_CATALOG_URL =
  "https://cdn.jsdelivr.net/gh/13140983173/laji@main/pluginhub/index.json";

/**
 * Tried when the URL above fails (jsDelivr's own branch cache can also serve a
 * stale copy, but an unreachable jsDelivr is the more common failure). Machine
 * owners who want the newest catalog immediately point
 * `NERVE_PLUGINHUB_CATALOG_URL` at the raw host instead.
 */
export const DEFAULT_PLUGINHUB_CATALOG_MIRRORS = [
  "https://raw.githubusercontent.com/13140983173/laji/main/pluginhub/index.json",
];

export const PLUGINHUB_CATALOG_TTL_MS = 60 * 60 * 1000;

/** Official built-in market source (implicit, not stored in sources.json). */
export const OFFICIAL_PLUGIN_SOURCE_NAME = "PluginHub";

export function pluginHubCatalogCachePath(): string {
  return path.join(pluginHubCacheDir(), "catalog.json");
}

/** Per-URL catalog cache: parallel sources must not thrash one shared cache file. */
export function pluginHubCatalogCachePathFor(url: string): string {
  const hash = createHash("sha1").update(url).digest("hex").slice(0, 12);
  return path.join(pluginHubCacheDir(), "catalogs", `${hash}.json`);
}

/** Converted external packs (repo archive → laji.plugin.toml + skills/). */
export function pluginHubPackCacheDir(): string {
  return path.join(pluginHubCacheDir(), "packs");
}

/** User-registered sources (team mirrors, local dirs). Official source is implicit. */
export function pluginHubSourcesPath(): string {
  return path.join(pluginHubCacheDir(), "sources.json");
}

/** Sources shipped with the app: the two external markets Laji can mirror. */
export const DEFAULT_PLUGIN_SOURCES: PluginHubSource[] = [
  { name: "DSH 插件市场", url: "https://cdn.dsh.so/market/index.json", enabled: true },
  {
    name: "AstrBot 插件集合",
    // jsDelivr mirror: raw.githubusercontent.com times out on CN networks, which
    // turned this default source into a permanent red dot on first run.
    url: "https://cdn.jsdelivr.net/gh/AstrBotDevs/AstrBot_Plugins_Collection@main/plugins.json",
    enabled: true,
  },
];

function readSourcesFile(): { rows: PluginHubSource[]; exists: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(pluginHubSourcesPath(), "utf8");
  } catch {
    // No sources.json yet: first run seeds the default markets below.
    return { rows: [], exists: false };
  }
  try {
    const parsed = JSON.parse(text) as { sources?: { name?: unknown; url?: unknown; enabled?: unknown }[] };
    const out: PluginHubSource[] = [];
    const seen = new Set<string>();
    for (const row of parsed.sources ?? []) {
      if (typeof row.name !== "string" || typeof row.url !== "string") continue;
      if (!row.name.trim() || !row.url.trim()) continue;
      const url = row.url.trim();
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ name: row.name.trim(), url, enabled: row.enabled !== false });
    }
    return { rows: out, exists: true };
  } catch {
    // Corrupt file: treat as "user deleted everything" rather than re-seeding.
    return { rows: [], exists: true };
  }
}

/**
 * Effective source list: user sources first (list order = priority), then the
 * official source appended as fallback. Deduped by URL so a saved row pointing
 * at the official catalog does not double-load. A missing sources.json (first
 * run) yields the default markets in dev; a packaged install seeds none of them.
 */
export function listPluginHubSources(opts: PluginHubOptions): PluginHubSource[] {
  const officialUrl = resolveDefaultCatalogUrl(opts);
  const read = readSourcesFile();
  // 安装包首启不播种第三方市场：干净的包只带 Laji 官方源，用户自己加。
  // dev 保留播种，方便本地验证外部目录。
  const seeds: PluginHubSource[] = opts.packaged ? [] : DEFAULT_PLUGIN_SOURCES.map((s) => ({ ...s }));
  const base: PluginHubSource[] = read.exists ? read.rows : seeds;
  const sources = base.filter((s) => s.url !== officialUrl);
  sources.push({ name: OFFICIAL_PLUGIN_SOURCE_NAME, url: officialUrl, enabled: true, builtin: true });
  return sources;
}

/** Persist user sources; the official source stays implicit and needs no row. */
export function writePluginHubSources(sources: PluginHubSource[]): void {
  const dir = pluginHubCacheDir();
  fs.mkdirSync(dir, { recursive: true });
  const rows = sources
    .filter((s) => !s.builtin && s.name.trim() !== "" && s.url.trim() !== "")
    .map((s) => ({ name: s.name.trim(), url: s.url.trim(), enabled: s.enabled !== false }));
  const tmp = `${pluginHubSourcesPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, sources: rows }, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, pluginHubSourcesPath());
}

export interface CatalogInstallSpec {
  /** `npm` 行带注册表包名（`name` + 精确 `version`），不是仓库。 */
  type: "bundled" | "github" | "raw" | "npm" | "release";
  owner?: string;
  repo?: string;
  ref?: string;
  /** npm package name, scope included (`@scope/pkg`). */
  name?: string;
  version?: string;
  /** `release` 行的标签与资产文件名；资产为 zip，内容即插件目录。 */
  tag?: string;
  asset?: string;
  /**
   * 多平台产物：键是平台键（`win-x64` / `mac-arm64` / `linux-x64`…，见
   * `shared/plugin-platform`），值是各平台各自的资产文件名。
   *
   * 写了这张表就以当前系统为准挑一份，`asset` 不再参与；挑不到时这一行明确
   * 判为「本机不可用」，而不是拿别的平台的包硬装。桌宠这类要编译产物的插件
   * 就靠它做到一个 id 覆盖全平台。
   */
  assets?: Record<string, string>;
  /**
   * 各平台产物各自的 sha256，键同 `assets`。`sha256` 是单平台旧写法的校验值，
   * 多平台时必须分开写，否则换一个平台就会校验失败。
   */
  assetSha256?: Record<string, string>;
  /** 可选完整性校验（小写 hex）。 */
  sha256?: string;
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
  /**
   * 市场列表的固定位次，越小越靠前。官方目录用它把角色包排到工具类前面；
   * 没写的行沿用「精选优先 + 名称」的旧排序。
   */
  order?: number;
  publisher?: string;
  permissions?: string[];
  downloads?: number;
  homepage?: string;
  /** 安装包大小（字节），发布时写入；用于详情弹窗的信息区。 */
  size?: number;
  /** 该行的最后更新日期（YYYY-MM-DD）。 */
  updated?: string;
  /** Source-native topic tags (DSH `metadata.keywords`, AstrBot `tags`). */
  keywords?: string[];
  /** Market-card media: repo-hosted URLs (same CDN as the catalog). */
  preview?: { image?: string; video?: string; images?: string[]; videos?: string[] };
  /** GitHub stars from DSH's `metadata.sortKeys.stars`. */
  stars?: number;
  /** Absent for external markets whose packages Laji cannot install (browse-only). */
  install?: CatalogInstallSpec;
  /**
   * Row belongs to another *agent runtime* (AstrBot's Python plugins). Historic:
   * these used to be browse-only, but the Python bridge (astrbot-bridge.py) runs
   * them now, so rows are installable and the install-time probe is the gate.
   * Kept for cache/catalog rows written by older builds.
   */
  botRuntime?: boolean;
}

interface CatalogDoc {
  version: number;
  updated_at?: string;
  plugins: CatalogPluginRow[];
  /**
   * Unlisted ids: rows stay in the catalog (install spec intact) but are kept out
   * of the market list. Cheaper than deleting a row — unlisting is reversible and
   * an already-installed copy keeps working.
   */
  hidden?: string[];
}

interface CachedCatalog {
  url: string;
  fetchedAt: string;
  /** Present on files written by this build; older files lack it and are refetched. */
  format?: number;
  doc: CatalogDoc;
}

/**
 * The cache stores the *normalised* doc, so a change to `normalizeCatalog` would
 * silently keep serving rows shaped by the old rules for a TTL. Bump this when
 * the mapping changes: older files then count as a miss and get refetched.
 */
const CATALOG_CACHE_FORMAT = 9;

export interface PluginHubOptions {
  appRoot: string;
  packaged: boolean;
}

/** Default catalog URL resolution for the built-in official source. */
export function resolveDefaultCatalogUrl(opts: PluginHubOptions): string {
  const env = process.env.NERVE_PLUGINHUB_CATALOG_URL?.trim();
  if (env) return env;

  // Packaged builds always read the remote catalog. `resources/packs/pluginhub`
  // is a snapshot of the build day, and preferring it froze every installed
  // client on whatever plugin versions shipped inside that particular
  // installer — the market then offered no update it could actually install.
  if (opts.packaged) return DEFAULT_PLUGINHUB_CATALOG_URL;

  // Dev runs read the repo copy so catalog edits show up without a rebuild.
  const local = resolveBundledCatalogFile(opts);
  return local ? pathToFileURL(local).href : DEFAULT_PLUGINHUB_CATALOG_URL;
}

/**
 * Build-time snapshot of the catalog: the copy electron-builder puts into
 * `resources`, or the repo file beside a dev checkout. Never a primary source
 * — only the fallback for a brand-new machine whose first fetch fails offline.
 */
export function resolveBundledCatalogFile(opts: PluginHubOptions): string | null {
  const candidates: string[] = [];
  if (opts.packaged) {
    candidates.push(path.join(process.resourcesPath, "packs", "pluginhub", "index.json"));
  } else {
    const repo = process.env.LAJI_DEV_REPO?.trim();
    if (repo) candidates.push(path.join(repo, "packs", "pluginhub", "index.json"));
    let dir = opts.appRoot;
    for (let i = 0; i < 8; i++) {
      candidates.push(path.join(dir, "packs", "pluginhub", "index.json"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/* ---------------------------------------------------------------------------
 * External market adapters
 *
 * Laji's own catalog is `{ plugins: [{ id, name, …, install }] }`. The markets we
 * mirror ship their own shapes:
 *   DSH     { format: 1, plugins: [{ name, title{en,zh}, description{en,zh},
 *             author, repository, metadata, versions[{ version, source }] }] }
 *   AstrBot { "<plugin-id>": { display_name, desc, author, repo, … } }
 * Both flatten into CatalogDoc so the merge loop stays single-shaped. Neither
 * publishes a Laji install plan, so their entries stay browse-only (the store
 * only materialises bundled packs anyway).
 * ------------------------------------------------------------------------- */

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/** Localised text: `{zh,en}` objects (DSH) or a plain string. */
function pickText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const rec = asRecord(value);
  if (!rec) return "";
  for (const key of ["zh", "zh-CN", "en"]) {
    const text = rec[key];
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return "";
}

/** `["a","b"]` or `"a, b"` → trimmed non-empty tags, capped so a runaway keyword
 *  list cannot bloat the market payload (11k entries get serialised to the UI). */
function stringList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const out = raw
    .filter((k): k is string => typeof k === "string")
    .map((k) => k.trim())
    .filter((k) => k !== "");
  return out.length > 0 ? out.slice(0, 12) : undefined;
}

/**
 * Canonical id for a row that came from an external market.
 *
 * Bundled packs and the official catalog use reverse-DNS ids and
 * `parsePluginManifest` refuses anything else — DSH ships npm-style names
 * (`@scope/pkg`, `dsh-x`) that would fail the moment we tried to install them.
 * External rows therefore land under the `hub.` namespace, which also keeps them
 * out of the way of first-party ids. `PLUGIN_ID_RE` caps ids at 64 chars.
 */
function externalPluginId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (slug === "") return "";
  return `hub.${slug}`.slice(0, 64).replace(/[-.]+$/, "");
}

function githubInstallFrom(url: unknown, ref?: unknown): CatalogInstallSpec | undefined {
  if (typeof url !== "string") return undefined;
  const match = /^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(url.trim());
  if (!match) return undefined;
  const spec: CatalogInstallSpec = { type: "github", owner: match[1]!, repo: match[2]! };
  if (typeof ref === "string" && ref.trim() !== "") spec.ref = ref.trim();
  return spec;
}

/**
 * npm row → install plan. 3844 of the DSH catalog's entries publish to the npm
 * registry instead of GitHub; the package name is `row.name` (scope intact) and
 * the version is the one the index resolved. Rows without either are not
 * installable, so no plan is written.
 */
function npmInstallFrom(name: unknown, version: unknown): CatalogInstallSpec | undefined {
  if (typeof name !== "string" || name.trim() === "") return undefined;
  if (typeof version !== "string" || version.trim() === "" || version.trim() === "0.0.0") return undefined;
  return { type: "npm", name: name.trim(), version: version.trim() };
}

/** Newest entry by publishTimestamp (falls back to the last one in the array). */
function latestVersion(versions: unknown): JsonRecord | null {
  if (!Array.isArray(versions)) return null;
  let best: JsonRecord | null = null;
  let bestTs = Number.NEGATIVE_INFINITY;
  for (const item of versions) {
    const rec = asRecord(item);
    if (!rec) continue;
    const ts = typeof rec.publishTimestamp === "number" ? rec.publishTimestamp : Number.NEGATIVE_INFINITY;
    if (best === null || ts >= bestTs) {
      best = rec;
      bestTs = ts;
    }
  }
  return best;
}

function fromDshRow(raw: unknown): CatalogPluginRow | null {
  const row = asRecord(raw);
  if (!row) return null;
  const rawId = typeof row.name === "string" ? row.name.trim() : "";
  const id = externalPluginId(rawId);
  if (id === "") return null;
  const latest = latestVersion(row.versions);
  const source = latest ? asRecord(latest.source) : null;
  const meta = asRecord(row.metadata);
  const repo = asRecord(row.repository);
  // DSH ships no display name: across 10219 entries `title` is either missing
  // (4597) or the repo slug itself — "@owner/repo" or "dsh-something" — and never
  // a human-facing name. Rendering "@owner/dsh-..." truncates every card, so fall
  // back to the package name with the @scope stripped (id keeps the full form and
  // is shown in the card's meta row, so nothing is lost). A title that really is
  // a name still wins, so upstream can start shipping them without a code change.
  const title = pickText(row.title);
  const isSlugTitle = title === "" || title === rawId || title.startsWith("@") || title.includes("/");
  const packageName = rawId.startsWith("@") && rawId.includes("/") ? rawId.slice(rawId.indexOf("/") + 1) : rawId;
  const sortKeys = meta ? asRecord(meta.sortKeys) : null;
  const version = latest && typeof latest.version === "string" ? latest.version : "0.0.0";
  // `git` rows give us a commit-pinned repo; `npm` rows (3844 of them) give a
  // registry package — both are downloadable, so both get an install plan. The
  // npm path is what makes UI plugins (widgets, pets, backgrounds) reachable at
  // all: they publish to npm and never appear as a GitHub source row.
  const install =
    source !== null && source.type === "git"
      ? githubInstallFrom(source.url, source.commit)
      : source !== null && source.type === "npm"
        ? npmInstallFrom(rawId, latest?.version)
        : undefined;
  return {
    id,
    name: isSlugTitle ? packageName : title,
    description: pickText(row.description),
    category: (meta && typeof meta.category === "string" ? meta.category : "") || "misc",
    version,
    publisher: typeof row.author === "string" ? row.author : "",
    homepage: repo && typeof repo.url === "string" ? repo.url : "",
    keywords: stringList(meta?.keywords),
    stars: sortKeys && typeof sortKeys.stars === "number" ? sortKeys.stars : undefined,
    install,
  };
}

function fromAstrbotRow(rawId: string, raw: unknown): CatalogPluginRow | null {
  const row = asRecord(raw);
  if (!row) return null;
  const id = externalPluginId(rawId);
  if (id === "") return null;
  const repo = typeof row.repo === "string" ? row.repo.trim() : "";
  return {
    id,
    name: (typeof row.display_name === "string" && row.display_name.trim()) || rawId,
    description:
      typeof row.desc === "string" && row.desc.trim() !== ""
        ? row.desc
        : typeof row.short_desc === "string"
          ? row.short_desc
          : "",
    category: typeof row.category === "string" ? row.category : "misc",
    version: typeof row.version === "string" ? row.version : "",
    publisher: typeof row.author === "string" ? row.author : "",
    homepage: repo,
    // AstrBot tags are arrays; three rows in the collection use a comma string.
    keywords: stringList(row.tags),
    install: githubInstallFrom(repo),
  };
}

/** Unlisted ids declared by a catalog; empty/blank entries are ignored. */
function catalogHiddenIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim());
  return ids.length > 0 ? ids : undefined;
}

/** Turn any supported market payload into the one shape the merge loop knows. */export function normalizeCatalog(raw: unknown): CatalogDoc {
  const doc = asRecord(raw);
  if (!doc) throw new Error("market payload is not a JSON object");

  if (Array.isArray(doc.plugins)) {
    const first = asRecord(doc.plugins[0]);
    if (first && Array.isArray(first.versions)) {
      return {
        version: 1,
        hidden: catalogHiddenIds(doc.hidden),
        plugins: doc.plugins.map(fromDshRow).filter((row): row is CatalogPluginRow => row !== null),
      };
    }
    return {
      version: typeof doc.version === "number" ? doc.version : 1,
      updated_at: typeof doc.updated_at === "string" ? doc.updated_at : undefined,
      hidden: catalogHiddenIds(doc.hidden),
      plugins: doc.plugins as CatalogPluginRow[],
    };
  }

  const rows = Object.entries(doc)
    .map(([id, value]) => fromAstrbotRow(id, value))
    .filter((row): row is CatalogPluginRow => row !== null);
  if (rows.length === 0) throw new Error("unrecognised market format");
  return { version: 1, plugins: rows };
}

/** github / release 计划都能推出仓库地址；release 型直指仓库根，github 型指到子目录。 */
function installHomepage(install: CatalogInstallSpec | undefined): string {
  const { owner, repo, ref, path } = install ?? {};
  if (typeof owner !== "string" || typeof repo !== "string") return "";
  const base = `https://github.com/${owner}/${repo}`;
  if (install?.type === "github" && typeof path === "string" && path.length > 0) {
    return `${base}/tree/${ref ?? "main"}/${path}`;
  }
  return base;
}

/**
 * 一行 release 安装计划在当前系统上该装哪份产物。
 *
 * `assets`（多平台）优先，`asset`（单平台旧写法）兜底。两者都覆盖不到本机时
 * 返回 `gap` —— 那句话同时进市场卡片的灰条和安装失败的错误信息，因为「装上了
 * 但跑不起来」对用户来说和「装不上」没有区别，索性在能解释的地方就解释清楚。
 */
export function releaseAssetFor(spec: CatalogInstallSpec): {
  asset: string;
  key?: PluginPlatformKey;
  gap?: string;
} {
  const platform = currentPluginPlatform();
  const mine = platform ?? "本机平台";
  const assets = spec.assets;
  if (assets !== undefined && Object.keys(assets).length > 0) {
    const picked = pickPlatformAsset(assets, platform);
    if (picked !== null) return { asset: picked.asset, key: picked.key };
    const published = declaredPlatforms(assets);
    return {
      asset: "",
      gap:
        published.length === 0
          ? `该插件没有为 ${mine} 发布安装包`
          : `该插件没有为 ${mine} 发布安装包（已发布：${published.join("、")}）`,
    };
  }
  const legacy = (spec.asset ?? "").trim();
  if (legacy === "") return { asset: "", gap: `该插件没有为 ${mine} 发布安装包` };
  return { asset: legacy, ...(platform === null ? {} : { key: platform }) };
}

/** release 型安装计划收窄：catalog 里字段可选，详情弹窗的变更日志需要确定值。 */
function releaseSpecOf(row: CatalogPluginRow): { owner: string; repo: string; tag: string; asset: string } | undefined {
  const inst = row.install;
  if (inst?.type !== "release") return undefined;
  const { owner, repo, tag } = inst;
  if (typeof owner !== "string" || typeof repo !== "string" || typeof tag !== "string") {
    return undefined;
  }
  // 本机没有对应产物时仍退回随便一份资产名：变更日志页签只用来查这个 tag 的
  // 发布说明，给它一个空名会让详情弹窗整块消失。
  const resolved = releaseAssetFor(inst).asset;
  const asset = resolved !== "" ? resolved : (Object.values(inst.assets ?? {})[0] ?? "");
  if (asset === "") return undefined;
  return { owner, repo, tag, asset };
}

export class PluginHub {
  private installPlans = new Map<string, CatalogInstallSpec>();
  constructor(private readonly opts: PluginHubOptions) {}

  /** Fetch every enabled source, merge by priority, tag each entry with its source. */
  async loadCatalog(refresh: boolean): Promise<{ entries: PluginMarketEntry[]; status: PluginHubRemoteStatus }> {
    this.installPlans.clear();
    // Conclusions from earlier installs/probes: a repo that shipped no SKILL.md
    // last week still ships none, and re-downloading it to re-learn that is what
    // made the market feel broken.
    const probes = readHubProbes(pluginHubCacheDir());

    const sources = listPluginHubSources(this.opts).filter((s) => s.enabled);
    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundledPacks = listBundledPluginPacks(roots);

    const statuses: PluginHubSourceStatus[] = [];
    const byId = new Map<string, PluginMarketEntry>();
    const hidden = new Set<string>();

    for (const source of sources) {
      const loaded = await this.loadOneSource(source, refresh);
      statuses.push({
        name: source.name,
        url: source.url,
        ok: loaded.doc !== null,
        fromCache: loaded.fromCache,
        error: loaded.error,
        pluginCount: loaded.doc ? loaded.doc.plugins.length : 0,
        fetchedAt: loaded.fetchedAt,
      });
      if (!loaded.doc) continue;
      for (const id of loaded.doc.hidden ?? []) hidden.add(id);
      for (const row of loaded.doc.plugins) {
        if (!row.id || !row.name) continue;
        // Ids become directory names and `laji-plugin://` hosts: a row carrying
        // `a/../b` or a 200-char id is a broken source, not a plugin.
        if (!isValidPluginId(row.id)) continue;
        // List order is priority: the first source declaring an id wins.
        if (byId.has(row.id)) continue;
        if (row.install) this.installPlans.set(row.id, row.install);
        // 多平台产物挑不到本机那份时，这一行现在就说清楚，而不是让用户装完
        // 一个跑不起来的二进制才发现。
        const releasePicked = row.install?.type === "release" ? releaseAssetFor(row.install) : undefined;
        const platformGap = releasePicked?.gap;
        // A stored "cannot be converted" only applies to the commit it was
        // reached on — a new release may well add SKILL.md or a theme.
        const storedProbe = probes[row.id];
        const catalogRef =
          row.install?.type === "release"
            ? `${row.install.tag ?? row.install.ref ?? ""}/${releasePicked?.asset ?? ""}`
            : row.install?.ref;
        const probe =
          storedProbe !== undefined &&
          (storedProbe.ref === undefined || catalogRef === undefined || storedProbe.ref === catalogRef)
            ? storedProbe
            : undefined;
        const pack = bundledPacks.get(row.id);
        if (pack) {
          byId.set(
            row.id,
            bundledEntryFromPack(row.id, pack, {
              name: row.name,
              description: row.description,
              category: row.category,
              version: row.version,
              kind: row.kind,
              trust: row.trust,
              featured: row.featured,
              order: row.order,
              publisher: row.publisher,
              permissions: row.permissions,
              downloads: row.downloads,
              homepage: row.homepage ?? installHomepage(row.install),
              size: row.size,
              updated: row.updated,
              preview: row.preview,
              release: releaseSpecOf(row),
              source: source.name,
            }),
          );
        } else {
          byId.set(row.id, {
            id: row.id,
            name: row.name,
            description: row.description,
            version: row.version,
            category: row.category,
            kind: row.kind ?? ["bundle"],
            trust: row.trust ?? "L0",
            featured: row.featured ?? false,
            order: row.order,
            publisher: row.publisher ?? "",
            permissions: row.permissions ?? [],
            catalog: source.url.startsWith("file:") ? "bundled" : "remote",
            source: source.name,
            dir: "",
            downloads: row.downloads ?? 0,
            homepage: row.homepage ?? installHomepage(row.install),
            size: row.size,
            updated: row.updated,
            release: releaseSpecOf(row),
            keywords: row.keywords,
            stars: row.stars,
            preview: row.preview,
            // A github / npm / release plan means the package can be fetched and
            // converted on install — including AstrBot's Python packages, which the
            // Python bridge runs. npm matters: UI plugins publish there, not to a repo;
            // release matters for packs shipping a built host app (the desktop pet).
            installable:
              (row.install?.type === "github" ||
                row.install?.type === "npm" ||
                row.install?.type === "release") &&
              row.botRuntime !== true &&
              platformGap === undefined,
            botRuntime: row.botRuntime,
            unavailableKind: probe?.kind ?? (platformGap === undefined ? undefined : "no-build"),
            unavailableReason: probe?.reason ?? platformGap,
          });
        }
      }
    }

    // Bundled packs absent from every catalog: append under the official source.
    for (const [id, pack] of bundledPacks) {
      if (byId.has(id)) continue;
      byId.set(id, bundledEntryFromPack(id, pack));
    }

    // Filtered last, not per row: a source later in the list may be the one that
    // lists an id as hidden, and bundled packs are appended after every source.
    const entries = Array.from(byId.values()).filter((entry) => !hidden.has(entry.id));
    const first = statuses[0];
    const status: PluginHubRemoteStatus = {
      url: first?.url ?? resolveDefaultCatalogUrl(this.opts),
      ok: statuses.length === 0 || statuses.some((s) => s.ok || s.fromCache),
      fetchedAt: first?.fetchedAt ?? null,
      fromCache: statuses.length > 0 && statuses.every((s) => s.fromCache),
      error:
        statuses
          .filter((s) => s.error)
          .map((s) => `${s.name}: ${s.error}`)
          .join("; ") || null,
      pluginCount: entries.length,
      sources: statuses,
    };

    // A pinned `order` beats the default featured-then-name arrangement; rows
    // without one (external markets, bundled packs) keep the old behaviour.
    entries.sort(
      (a, b) =>
        (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) ||
        Number(b.featured) - Number(a.featured) ||
        a.name.localeCompare(b.name),
    );
    return { entries, status };
  }

  /** Load a single source: fresh fetch with per-URL cache and offline fallback. */
  private async loadOneSource(
    source: PluginHubSource,
    refresh: boolean,
  ): Promise<{ doc: CatalogDoc | null; fromCache: boolean; fetchedAt: string | null; error: string | null }> {
    const cached = readCachedCatalogFor(source.url);
    // A cache written by an older mapping is still better than an empty market
    // when the source is unreachable — it is used for the offline fallback only,
    // never as a fresh hit, so one successful fetch upgrades it.
    const cacheUsable = cached !== null && cached.format === CATALOG_CACHE_FORMAT;
    const cacheFresh = cacheUsable && Date.now() - Date.parse(cached.fetchedAt) < PLUGINHUB_CATALOG_TTL_MS;

    if (!refresh && cacheFresh && cached) {
      return { doc: cached.doc, fromCache: true, fetchedAt: cached.fetchedAt, error: null };
    }

    try {
      const doc = await this.fetchOfficialCatalog(source.url);
      const fetchedAt = new Date().toISOString();
      writeCachedCatalogFor(source.url, { url: source.url, fetchedAt, doc });
      return { doc, fromCache: false, fetchedAt, error: null };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (cached) {
        return { doc: cached.doc, fromCache: true, fetchedAt: cached.fetchedAt, error };
      }
      if (source.builtin && !source.url.startsWith("file:")) {
        // Official source offline and never cached: fall back to the catalog
        // bundled with the app so a fresh install behind a firewall still lists
        // plugins. Frozen at build time, hence only this last resort.
        const fileFallback = resolveBundledCatalogFile(this.opts);
        if (fileFallback) {
          try {
            return {
              doc: normalizeCatalog(JSON.parse(fs.readFileSync(fileFallback, "utf8"))),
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

  /**
   * Downloadable source for a market entry, or null when it carries none
   * (bundled packs, rows whose index gave neither a repo nor an npm package).
   *
   * Two shapes because two ecosystems: GitHub rows are commit-pinned repo
   * archives, npm rows are registry tarballs. The DSH catalog splits roughly
   * 6372 / 3844 between them, so handling only GitHub silently greyed out a
   * third of the market.
   */
  remoteInstallPlan(id: string): RemoteInstallPlan | null {
    const spec = this.installPlans.get(id);
    if (spec === undefined) return null;
    if (spec.type === "github") {
      const owner = (spec.owner ?? "").trim();
      const repo = (spec.repo ?? "").trim();
      if (owner === "" || repo === "") return null;
      return { type: "github", owner, repo, ref: spec.ref };
    }
    if (spec.type === "npm") {
      const name = (spec.name ?? "").trim();
      const version = (spec.version ?? "").trim();
      if (name === "" || version === "") return null;
      return { type: "npm", name, version };
    }
    if (spec.type === "release") {
      const owner = (spec.owner ?? "").trim();
      const repo = (spec.repo ?? "").trim();
      const tag = (spec.tag ?? spec.ref ?? "").trim();
      const picked = releaseAssetFor(spec);
      if (owner === "" || repo === "" || tag === "" || picked.asset === "") return null;
      const asset = picked.asset;
      // 每个平台一份产物、一份校验值：优先取本平台那条，再退回旧写法。
      const perAsset = picked.key === undefined ? undefined : spec.assetSha256?.[picked.key];
      const sha256 = (perAsset ?? spec.sha256 ?? "").trim().toLowerCase();
      return { type: "release", owner, repo, tag, asset, ...(sha256 === "" ? {} : { sha256 }) };
    }
    return null;
  }

  /**
   * 为什么这一行在本机装不了（目前只有「没有为这个平台发布产物」一种）。
   * 安装路径用它把一句具体的话放进错误里，而不是笼统的「来源不可用」。
   */
  installBlocker(id: string): string | undefined {
    const spec = this.installPlans.get(id);
    if (spec?.type !== "release") return undefined;
    return releaseAssetFor(spec).gap;
  }

  /**
   * GitHub repo a market entry installs from, or null when the entry carries no
   * downloadable source (bundled packs, npm-only rows). The install path uses it
   * to fetch + convert external entries into a real Laji pack.
   */
  remoteGithubPlan(id: string): { owner: string; repo: string; ref?: string } | null {
    const plan = this.remoteInstallPlan(id);
    if (plan === null || plan.type !== "github") return null;
    // Keep the old shape free of the `type` tag: callers destructure it straight
    // into `downloadRepoArchive`, which takes an owner/repo/ref triple.
    return plan.ref === undefined
      ? { owner: plan.owner, repo: plan.repo }
      : { owner: plan.owner, repo: plan.repo, ref: plan.ref };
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
      return normalizeCatalog(JSON.parse(fs.readFileSync(p, "utf8")));
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Read as text first: a market *page* URL answers 200 with an HTML document, and
    // `res.json()` would then surface V8's `Unexpected token '<'` at the user. Name the
    // real problem instead — the address has to point at an index.json.
    const body = await res.text();
    if (!/^\s*[[{]/.test(body)) {
      const type = res.headers.get("content-type") ?? "unknown";
      throw new Error(`not a JSON index (${type}) — use the index.json URL`);
    }
    return normalizeCatalog(JSON.parse(body) as CatalogDoc);
  }

  /**
   * Official catalog with mirror fallback. Only the default URL has mirrors:
   * an explicit `NERVE_PLUGINHUB_CATALOG_URL` or a user source is taken as-is.
   */
  private async fetchOfficialCatalog(url: string): Promise<CatalogDoc> {
    const candidates = url === DEFAULT_PLUGINHUB_CATALOG_URL ? [url, ...DEFAULT_PLUGINHUB_CATALOG_MIRRORS] : [url];
    let firstError: unknown = null;
    for (const candidate of candidates) {
      try {
        return await this.fetchCatalog(candidate);
      } catch (e) {
        firstError ??= e;
      }
    }
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }
}

function readCachedCatalogFor(url: string): CachedCatalog | null {
  for (const file of [pluginHubCatalogCachePathFor(url), pluginHubCatalogCachePath()]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CachedCatalog;
      // `format` is checked by the caller, not here: a stale-shape cache is still
      // the only thing that keeps the market populated when the source is down.
      if (parsed.url === url && parsed.doc) return parsed;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function writeCachedCatalogFor(url: string, doc: CachedCatalog): void {
  const file = pluginHubCatalogCachePathFor(url);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const stamped = { ...doc, format: CATALOG_CACHE_FORMAT };
  fs.writeFileSync(tmp, `${JSON.stringify(stamped, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

export function mergePluginCatalogKind(
  bundledCount: number,
  remoteCount: number,
): "bundled" | "remote" | "mixed" {
  if (remoteCount === 0) return "bundled";
  if (bundledCount === 0) return "remote";
  return "mixed";
}
