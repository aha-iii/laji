// Local plugin install dir, registry, and contribution apply (skills + MCP + rules).

import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";

import type {
  PluginActionResult,
  PluginCard,
  PluginContributionDetail,
  PluginContributionItem,
  PluginHubSource,
  PluginListView,
  PluginMarketFacet,
  PluginMarketEntry,
  PluginMarketPageView,
  PluginMarketQuery,
  PluginMarketSourceFacet,
  PluginMarketView,
} from "../shared/desktop-messages";
import { formatSingleServerJson } from "../shared/mcp-cursor-json";
import type { CursorMcpServerEntry } from "../shared/mcp-cursor-json";
import { parsePluginManifest, pluginManifestFileName, contextLayerDestFileName, expertDestFileName, ruleDestFileName } from "../shared/plugin-manifest";
import type { PluginManifest } from "../shared/plugin-manifest";
import { PLUGIN_SCHEME } from "../shared/plugin-asset-path";
import type { VisualPluginDto, WebExtensionDto } from "../shared/desktop-messages";
import { parseSkill, validateSkill } from "../shared/skill-format";
import { parseExpert } from "../shared/expert-format";
import type { McpCustomStore } from "./mcp-custom-store";
import { ExpertsStore, removeContextLayerFiles, removeExpertFiles } from "./experts-store";
import { globalContextLayersDir, globalExpertsDir, globalPluginRulesDir, pluginAppsInstallRoot, pluginsInstallRoot, pluginsRegistryPath } from "./laji-paths";
import { appMatchesPlatform, expandAppTokens, platformTag } from "./plugin-apps";
import { listPluginHubSources, PluginHub, mergePluginCatalogKind, writePluginHubSources, pluginHubCacheDir, pluginHubPackCacheDir, OFFICIAL_PLUGIN_SOURCE_NAME, PLUGINHUB_CATALOG_TTL_MS } from "./plugin-hub";
import { materializeRemotePack, probeRemotePack, RemotePluginError, bridgeToolsFromManifest, writeHubProbe } from "./plugin-remote";
import type { ProbeOutcome } from "./plugin-remote";
import { expandMcpEntry } from "./dsh-bridge";
import { readWebExtension } from "./plugin-web-ext";
import { listBundledPluginPacks, pluginPackCandidates } from "./plugin-market";
import { deleteSkinPack, installSkinPack, skinPacksRoot, syncPackSkinRegistry } from "./skin-packs";
import { globalSkillsDir, skillsRegistryPath } from "./skills-store";
import { ensureHostDependencies } from "./host-deps";
import type { DependencyProgress, EnsureDependenciesResult } from "./host-deps";
import { resolveInside } from "./files";

export { pluginsInstallRoot, pluginsRegistryPath };

/**
 * 随包分发的内置插件里，哪些允许首启自动安装。
 *
 * 2.0.2 起为空：任务中心、两套皮肤、桌宠 pet-hands、启动动画全部改为纯市场条目，
 * 用户不点就什么都不会装——「自己什么都没点，注册表里已经躺着几个插件」正是要消除的。
 * 改这个名单只影响新装用户，已经装过的保持原样（卸载后由 `dismissed` 记住不再装回）。
 */
export const BUNDLED_AUTOLOAD_IDS: ReadonlySet<string> = new Set<string>();

export interface PluginStoreOptions {
  appRoot: string;
  packaged: boolean;
  /** 皮肤包的落盘根（`<userData>/skins/`）；缺席时皮肤插件不写盘。 */
  userDataDir?: string;
  /** 允许首启自动安装的内置包 id；缺省为 {@link BUNDLED_AUTOLOAD_IDS}。 */
  autoloadIds?: ReadonlySet<string>;
}

/** 已解盘的独立客户端产物（registry 记录）。 */
export interface StandaloneInstalled {
  id: string;
  name: string;
  /** 解盘后的产物根目录（绝对路径）。 */
  dir: string;
  /** 可执行入口（绝对路径）。 */
  executable: string;
  /** 产物匹配的平台 tag。 */
  platform: string;
  args: string[];
  /** Launchpad 磁贴图标名（缺省回退 `plug`）。 */
  icon?: string;
}

interface PluginInstalledRecord {
  version: string;
  path: string;
  installedAt: string;
  contributions: {
    skills: string[];
    mcp: string[];
    rules: string[];
    workbench: WorkbenchContribution[];
    context_layers: string[];
    experts: string[];
    /** `[[contributions.intro]]` 的 id 列表：非空 = 这个插件要求启动动画。 */
    intro?: string[];
    /** 桥接包暴露的工具名（写进 MCP 的那一半由桥在运行时提供）。 */
    tools?: string[];
    /** 内嵌独立客户端产物（脱离宿主启动），落盘在插件目录之外。 */
    standalone?: StandaloneInstalled[];
  };
}

/** A `[[contributions.workbench]]` entry: a client module injected into the renderer. */
export interface WorkbenchContribution {
  id: string;
  title: string;
  /** Plugin-relative path of the client entry module; "" for a legacy id-only record. */
  entry: string;
  /** 声明的皮肤 id：插件是这个皮肤的外观层，装它就装这个皮肤。 */
  skin?: string;
}

interface PluginsRegistryDoc {
  installed: Record<string, PluginInstalledRecord>;
  enabled: Record<string, boolean>;
  /**
   * Explicit approval to inject a plugin's client module into the renderer.
   * Installing a plugin with a `[[contributions.workbench]]` entry is not consent
   * to run third-party UI code, so this stays false until the user confirms.
   */
  workbenchTrusted?: Record<string, boolean>;
  /**
   * id → 授权当时的皮肤 id。视觉插件只在它被装进来的那个皮肤下加载。
   * 缺席 = 未记录（旧版本授权的插件），行为不变：不限皮肤。
   */
  workbenchSkin?: Record<string, string>;
  /** plugin id → 它安装的皮肤包 id（包内 `skin/` 已落盘到 `skins/<id>/`）。 */
  skinPacks?: Record<string, string>;
  /**
   * plugin id → 它声明的启动动画 id。**只有**登记在这里、且插件装着并启用的，
   * 启动时才播视频（判定见模块级 `shouldPlayStartupIntro`）。
   * 卸载会把对应 key 删掉；空表 = 没有任何插件要求启动动画，就不播。
   */
  intro?: Record<string, string>;
  /**
   * 用户手动卸载过的内置包 id。旧版本会把内置包随启动装好，但用户明确卸掉的那一个
   * 不再自动装回——否则「卸载」就是假的。
   */
  dismissed?: Record<string, true>;
  /**
   * Web 扩展（外部 UI 插件）在渲染层跑挂过的记录。有记录就不再加载——
   * 一个会白屏的插件不该每次启动都再试一遍；重装会清掉它。
   */
  webExtFailed?: Record<string, { at: string; reason: string }>;
  /** Console SyncPlan placeholder: org-allowed plugin ids (P2 governance). */
  allowed?: Record<string, boolean>;
  /**
   * 上次把桥接 MCP 条目写进配置时用的宿主可执行文件路径。
   * 与当前 `process.execPath` 不同 = 应用升级过，需要重写一遍。
   */
  bridgeExecPath?: string;
}

interface SkillsRegistryDoc {
  overrides: Record<string, { enabled: boolean }>;
  installed: Record<string, { source: string; installedAt: string }>;
}

/**
 * 删插件目录，Windows 上被占用时重试。
 *
 * 插件自己的长驻程序是以插件目录为 `cwd` 起来的（`contributions.apps`），目录被别人的
 * 工作目录占着时 `rmdir` 返回共享冲突，Node 抛 `EPERM`；`taskkill` 之后到句柄释放之间
 * 还有几十毫秒的窗口。卸载是一次性动作，重试比把一句 `EPERM` 扔给界面划算。
 *
 * @returns `null` 表示删干净；否则返回最后一次的错误。
 */
function removeDirWithRetry(dir: string, attempts = 8, delayMs = 120): Error | null {
  let last: Error | null = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
      return null;
    } catch (e) {
      last = e instanceof Error ? e : new Error(String(e));
      const code = (e as NodeJS.ErrnoException).code;
      // 只有“被占用/有只读项”值得等；ENOENT 等其它错重试也不会变好。
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES" && code !== "ENOTEMPTY") return last;
      // uninstall 是同步 API（IPC 直接取返回值），这里只需要几百毫秒的同步等待。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
  return last;
}

/** 按 key 统计行数，用于市场左侧源行与分类 chip 上的数字。 */
function countBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of rows) {
    const k = key(row);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

/** Same fields the renderer's search box used to match on, now evaluated in main. */
function matchesMarketQuery(p: PluginMarketEntry, needle: string): boolean {
  return (
    p.id.toLowerCase().includes(needle) ||
    p.name.toLowerCase().includes(needle) ||
    p.description.toLowerCase().includes(needle) ||
    (p.publisher?.toLowerCase() ?? "").includes(needle)
  );
}

export class PluginStore {
  private readonly hub: PluginHub;
  private readonly experts: ExpertsStore;
  /**
   * Merged catalog reused for one TTL. Reading and parsing the per-source caches
   * (7 MB, ~11k rows) is the single heaviest step of opening the workshop, and the
   * renderer asks again on every probe / install / page change.
   */
  private marketView: { at: number; view: PluginMarketView } | null = null;

  constructor(
    private readonly opts: PluginStoreOptions,
    private readonly mcpCustom: McpCustomStore,
  ) {
    this.hub = new PluginHub(opts);
    this.experts = new ExpertsStore({ appRoot: opts.appRoot, packaged: opts.packaged });
  }

  async market(refresh = false): Promise<PluginMarketView> {
    const cached = this.marketView;
    if (!refresh && cached !== null && Date.now() - cached.at < PLUGINHUB_CATALOG_TTL_MS) return cached.view;
    const { entries, status } = await this.hub.loadCatalog(refresh);
    const bundled = entries.filter((e) => e.catalog === "bundled").length;
    const remote = entries.filter((e) => e.catalog === "remote").length;
    // Sort once here: a page request then only filters and slices, instead of
    // re-sorting eleven thousand rows with localeCompare on every keystroke.
    const plugins = [...entries].sort((a, b) => {
      const ao = a.order ?? Number.MAX_SAFE_INTEGER;
      const bo = b.order ?? Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      if (a.featured !== b.featured) return a.featured ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const view: PluginMarketView = { catalog: mergePluginCatalogKind(bundled, remote), remote: status, plugins };
    this.marketView = { at: Date.now(), view };
    return view;
  }

  /**
   * One page of the market. The renderer no longer receives all ~11k merged rows:
   * filtering, faceting and paging stay here, so the IPC payload is a page (24
   * rows) plus the numbers the filter rows and category chips draw.
   */
  async marketPage(q: PluginMarketQuery = {}): Promise<PluginMarketPageView> {
    const view = await this.market(Boolean(q.refresh));
    const rows = view.plugins;
    const needle = (q.query ?? "").trim().toLowerCase();
    const sourceSel = q.source ?? null;
    const categorySel = q.category ?? null;
    const pageSize = Math.min(Math.max(Math.trunc(q.pageSize ?? 24), 1), 96);

    const matched = needle === "" ? rows : rows.filter((p) => matchesMarketQuery(p, needle));
    const sourceKey = (p: PluginMarketEntry): string => p.source ?? OFFICIAL_PLUGIN_SOURCE_NAME;

    const sourceCounts = countBy(matched, sourceKey);
    const scoped = sourceSel === null ? matched : matched.filter((p) => sourceKey(p) === sourceSel);
    // Category order is ranked on the whole source scope, so the chips keep their
    // positions while a search narrows the numbers.
    const sourceScope = sourceSel === null ? rows : rows.filter((p) => sourceKey(p) === sourceSel);
    const rank = countBy(sourceScope, (p) => p.category);
    const categoryCounts = countBy(scoped, (p) => p.category);
    const categories: PluginMarketFacet[] = [...categoryCounts.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => (rank.get(b.key) ?? 0) - (rank.get(a.key) ?? 0) || b.count - a.count);

    const statuses = view.remote.sources ?? [];
    const sources: PluginMarketSourceFacet[] = [];
    for (const s of statuses) sources.push({ key: s.name, count: sourceCounts.get(s.name) ?? 0, status: s });
    const official = sourceCounts.get(OFFICIAL_PLUGIN_SOURCE_NAME) ?? 0;
    if (official > 0 && !sources.some((s) => s.key === OFFICIAL_PLUGIN_SOURCE_NAME)) {
      sources.unshift({ key: OFFICIAL_PLUGIN_SOURCE_NAME, count: official, status: null });
    }
    for (const [key, count] of sourceCounts) {
      if (!sources.some((s) => s.key === key)) sources.push({ key, count, status: null });
    }

    const filtered = categorySel === null ? scoped : scoped.filter((p) => p.category === categorySel);
    const total = filtered.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(Math.trunc(q.page ?? 1), 1), pageCount);
    return {
      catalog: view.catalog,
      remote: view.remote,
      plugins: filtered.slice((page - 1) * pageSize, page * pageSize),
      total,
      page,
      pageSize,
      pageCount,
      categories,
      sources,
      scopedTotal: scoped.length,
      queryTotal: matched.length,
      marketTotal: rows.length,
    };
  }

  listSources(): { sources: PluginHubSource[] } {
    return { sources: listPluginHubSources(this.opts) };
  }

  saveSources(sources: PluginHubSource[]): { sources: PluginHubSource[] } {
    writePluginHubSources(sources);
    return this.listSources();
  }

  list(): PluginListView {
    const reg = this.readRegistry();
    const cards: PluginCard[] = [];
    for (const [id, rec] of Object.entries(reg.installed)) {
      let name = id;
      let description = "";
      let version = rec.version;
      let items: PluginContributionItem[] = [];
      const contrib = normalizeContributions(rec.contributions);
      try {
        const text = fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8");
        const m = parsePluginManifest(text);
        name = m.plugin.name;
        description = m.plugin.description ?? "";
        version = m.plugin.version;
        items = contributionItems(rec.path, m, contrib.tools ?? bridgeToolsFromManifest(text));
      } catch {
        /* keep id */
      }
      cards.push({
        id,
        name,
        description,
        version,
        path: rec.path,
        enabled: reg.enabled[id] !== false,
        installedAt: rec.installedAt,
        skillCount: contrib.skills.length,
        mcpCount: contrib.mcp.length,
        ruleCount: contrib.rules.length,
        workbenchCount: contrib.workbench.filter((c) => (c.entry ?? "") !== "").length,
        workbenchTitles: contrib.workbench.filter((c) => c.entry !== "").map((c) => c.title),
        workbenchSkins: contrib.workbench.map((c) => c.skin).filter((s): s is string => Boolean(s)),
        workbenchTrusted: reg.workbenchTrusted?.[id] === true,
        contextLayerCount: contrib.context_layers.length,
        expertCount: contrib.experts.length,
        introCount: (contrib.intro ?? []).length,
        bridgeTools: contrib.tools ?? [],
        standalone: (contrib.standalone ?? []).map((s) => ({ id: s.id, name: s.name, executable: s.executable, icon: s.icon })),
        items,
        // 这个插件如果有界面脚本且跑挂过，「已安装」就得跟着说明白，否则用户只会
        // 看到绿灯和一个什么也没发生的界面。
        ...(reg.webExtFailed?.[id] !== undefined
          ? { runtime: { state: "failed" as const, reason: reg.webExtFailed[id].reason } }
          : {}),
      });
    }
    cards.sort((a, b) => a.name.localeCompare(b.name));
    return {
      installRoot: pluginsInstallRoot(),
      registryPath: pluginsRegistryPath(),
      plugins: cards,
    };
  }

  /**
   * 详情页点开一条贡献：能看到的东西都在这里。
   *
   * 技能/规则/专家/上下文层的正文本就在包里，原样读出来；连接器没有「正文」，给
   * 它展开后的启动配置——`${python}`、`${plugin}` 这类占位符换成真路径，否则用户
   * 看到的只是一串既看不懂也无法复现的占位符。
   */
  readContribution(
    id: string,
    kind: string,
    name: string,
    ref: string,
  ): PluginContributionDetail {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (rec === undefined) throw new Error(`插件未安装：${id}`);
    const packDir = rec.path;

    let contributions: NonNullable<PluginManifest["contributions"]> = {};
    try {
      const manifest = parsePluginManifest(fs.readFileSync(path.join(packDir, pluginManifestFileName()), "utf8"));
      contributions = manifest.contributions ?? {};
    } catch {
      /* 清单丢了也尽量给：下面按 ref 直接找文件。 */
    }

    if (kind === "mcp") {
      const entries = contributions.mcp ?? [];
      const entry = entries.find((e) => e.name === name) ?? entries.find((e) => (e.url || e.command || e.transport) === ref);
      if (entry !== undefined) {
        const expanded = expandMcpEntry(entry, packDir);
        const transport = (entry.transport ?? (entry.url !== undefined ? "http" : "stdio")).trim() || "stdio";
        const shown: Record<string, unknown> = { transport };
        if (entry.url !== undefined) shown.url = entry.url;
        if (entry.command !== undefined) shown.command = expanded.command;
        if (expanded.args.length > 0) shown.args = expanded.args;
        const env = redactEnv(expanded.env);
        if (Object.keys(env).length > 0) shown.env = env;
        return {
          title: entry.name,
          meta: [transport, entry.url ?? entry.command ?? ""].filter((s) => s !== ""),
          body: ["```json", JSON.stringify(shown, null, 2), "```"].join("\n"),
        };
      }
    }

    const file = contributionFile(packDir, kind, ref, contributions);
    if (file !== null) {
      const rel = path.relative(packDir, file).replace(/\\/g, "/");
      let body = "";
      try {
        body = fs.readFileSync(file, "utf8");
      } catch {
        body = "";
      }
      return { title: name === "" ? path.basename(file) : name, meta: [rel], body };
    }

    // 没有可读正体的类别（桥接工具、界面入口、桌面应用、启动动画、皮肤）：
    // 返回空正文，由界面给一句兑底说明。`ref` 只有真是包内相对路径时才当副标题：
    // 桌面应用的 ref 是清单里未展开的命令（`${env:LAJI_PET_EXE}`）、皮肤是皮肤 id，
    // 这两类贴到详情页上用户既看不懂也不是位置。
    const relRef = ref.trim().replace(/\\/g, "/");
    const isPackPath = relRef.includes("/") && !relRef.includes("${");
    return { title: name === "" ? ref : name, meta: isPackPath ? [relRef] : [], body: "" };
  }

  /** 见模块级 `shouldPlayStartupIntro`；这里只是带上本实例的注册表位置。 */
  shouldPlayStartupIntro(env: NodeJS.ProcessEnv = process.env): boolean {
    return shouldPlayStartupIntro(pluginsRegistryPath(), env);
  }

  /**
   * 内置包播种：把随应用分发、且列在 {@link BUNDLED_AUTOLOAD_IDS} 里的包装好。
   * 该名单默认为空，所以线上行为是「首启一个都不装」，所有内置包（任务中心、皮肤包、
   * pet-hands、启动动画）都要用户到市场点加号。白名单非空时仍是完整的播种 + 升级逻辑
   * （测试用它验证内置包随应用升级）。
   * 已在注册表里的跳过；用户手动卸载过的（`dismissed`）跳过，否则卸载就是假的。
   * 返回播种时装上的皮肤，供首启动直接生效。
   */
  async ensureBundledPlugins(): Promise<{ skins: string[] }> {
    const autoload = this.opts.autoloadIds ?? BUNDLED_AUTOLOAD_IDS;
    const reg = this.readRegistry();
    this.repairInstalledSkinPacks(reg);
    // 白名单为空时不必扫包目录解析 manifest：每次启动都会走这条路径。
    if (autoload.size === 0) return { skins: [] };
    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const packs = listBundledPluginPacks(roots);
    const skins: string[] = [];
    for (const [id, pack] of packs) {
      if (reg.dismissed?.[id] === true) continue;
      let manifest: ReturnType<typeof parsePluginManifest>;
      try {
        manifest = parsePluginManifest(fs.readFileSync(pack.manifestPath, "utf8"));
      } catch {
        continue;
      }
      const installedRec = reg.installed[id];
      // 未列入白名单的内置包不装也不升级：它们和远程市场条目同待遇。
      if (!autoload.has(manifest.plugin.id)) continue;
      // 启动动画不参与内置播种：它是纯市场能力，用户自己装了才生效。
      // 「随包预装一段全屏视频」在用户眼里就是应用自带的开屏广告，卸过一次更说不清。
      if ((manifest.contributions?.intro ?? []).length > 0) continue;
      // 内置包随应用升级：包内版本变了就重装，否则老用户手里那个旧壳永远拿不到
      // 新加的皮肤/动态入口（installFromDir 会更新 path、contributions 与授权）。
      if (installedRec !== undefined && installedRec.version === manifest.plugin.version) continue;
      if (installedRec === undefined) {
        const contributes = Object.values(manifest.contributions ?? {}).some(
          (list) => Array.isArray(list) && list.length > 0,
        );
        if (!contributes) continue;
        // 带外部程序的包（桌宠/托盘）不自动装：体量大，首次复制会卡住启动，
        // 而且拉起一个常驻进程应当由用户决定。
        if ((manifest.contributions?.apps ?? []).length > 0) continue;
      }
      try {
        const res = await this.installFromDir(pack.dir, undefined, false);
        if (res.skin) skins.push(res.skin);
      } catch {
        /* 装不上不能挡住启动 */
      }
    }
    return { skins };
  }

  /**
   * 皮肤落盘是后加的一步：更早装下的插件只在注册表里留了插件目录，`skins/<id>/` 从没写过，
   * 而「已安装」会让播种直接跳过它——皮肤就到了不了设置页。启动时按插件目录补一次。
   * 只补缺失的包，不改当前生效皮肤：升级不该把用户正在用的皮换掉。
   */
  repairInstalledSkinPacks(reg: PluginsRegistryDoc = this.readRegistry()): void {
    const userDataDir = this.opts.userDataDir;
    if (!userDataDir) return;
    let changed = false;
    for (const [id, rec] of Object.entries(reg.installed)) {
      let declared: string | undefined;
      try {
        const m = parsePluginManifest(fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8"));
        declared = (m.contributions?.workbench ?? [])
          .map((c) => (c.skin ?? "").trim())
          .find((s) => s !== "");
      } catch {
        continue;
      }
      const source = path.join(rec.path, "skin");
      if (declared === undefined || !fs.existsSync(path.join(source, "skin.json"))) continue;
      if (reg.skinPacks?.[id] === declared && fs.existsSync(path.join(skinPacksRoot(userDataDir), declared))) {
        continue;
      }
      try {
        const res = installSkinPack(userDataDir, source);
        if (res.id !== declared) continue;
        reg.skinPacks = { ...(reg.skinPacks ?? {}), [id]: res.id };
        if (reg.workbenchSkin?.[id] === undefined) {
          reg.workbenchSkin = { ...(reg.workbenchSkin ?? {}), [id]: res.id };
        }
        changed = true;
      } catch {
        /* 补不上就维持原状：用户仍可卸载重装 */
      }
    }
    if (changed) {
      syncPackSkinRegistry(userDataDir);
      this.writeRegistry(reg);
    }
  }

  /**
   * 桥接插件把宿主可执行文件路径烘进了 MCP 配置（`${node}` 展开）。应用升级后
   * 路径会变（`app-1.7.3/` → `app-1.8.0/`），旧条目指向不存在的 exe，桥就静默失效。
   * 启动时对一次账：路径没变就什么都不做。
   */
  syncBridgeCommands(): void {
    const reg = this.readRegistry();
    const current = new Map(this.mcpCustom.list().servers.map((s) => [s.name, s.entry]));
    let touched = false;
    for (const [id, rec] of Object.entries(reg.installed)) {
      if (reg.enabled[id] === false) continue;
      let manifest: PluginManifest;
      try {
        manifest = parsePluginManifest(fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8"));
      } catch {
        continue;
      }
      for (const c of manifest.contributions?.mcp ?? []) {
        if (!isBridgeCommand(c.command)) continue;
        const want = mcpContributionToEntry(c, rec.path);
        // 逐条比，不靠 `bridgeExecPath` 这个全局标记短路：同名条目可能被别处
        // 改过（例如手工装包时写进了另一套 node），全局标记一样就永远不修它。
        if (sameLaunchTarget(current.get(c.name), want)) continue;
        try {
          this.mcpCustom.saveJson(formatSingleServerJson(c.name, want));
          touched = true;
        } catch {
          /* 写不进去也不能挡住启动 */
        }
      }
    }
    if (touched || reg.bridgeExecPath !== process.execPath) {
      reg.bridgeExecPath = process.execPath;
      this.writeRegistry(reg);
    }
  }

  /**
   * 已启用插件里由桥提供的 MCP server 名。
   *
   * 引擎启动时只登记 `[[mcp.servers]]`、不握手，所以要有人替它连一次；否则重启
   * 之后「工具插件」的工具要等用户去 MCP 页点重连才回到工具箱。
   */
  bridgeMcpServers(): string[] {
    const reg = this.readRegistry();
    const out: string[] = [];
    for (const [id, rec] of Object.entries(reg.installed)) {
      if (reg.enabled[id] === false) continue;
      try {
        const manifest = parsePluginManifest(fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8"));
        for (const c of manifest.contributions?.mcp ?? []) {
          if (isBridgeCommand(c.command) && c.name.trim() !== "") out.push(c.name);
        }
      } catch {
        /* unreadable manifest: nothing to connect */
      }
    }
    return out;
  }

  private isBundledId(id: string): boolean {
    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    return listBundledPluginPacks(roots).has(id);
  }

  async install(
    id: string,
    skin?: string,
    opts?: { onProgress?: (progress: DependencyProgress) => void },
  ): Promise<PluginActionResult> {
    const view = await this.market(false);
    const entry = view.plugins.find((p) => p.id === id);
    if (!entry) throw new Error(`plugin not found in catalog: ${id}`);

    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundled = listBundledPluginPacks(roots);
    let srcDir = this.hub.resolveBundledDir(id, bundled) ?? (entry.dir !== "" ? entry.dir : null);
    // 目录存在不等于它是插件包：源码工程、构建中间目录、界面上的旧快照都能指到
    // 一个没有清单的目录，走进去只会以一个 ENOENT（laji.plugin.toml 打不开）结束，
    // 用户看到的却是「下载并校验插件包失败」。一律当「没有本地包」，让 Release 接手。
    if (srcDir !== null && !fs.existsSync(path.join(srcDir, pluginManifestFileName()))) {
      srcDir = null;
    }

    if (srcDir === null || !fs.existsSync(srcDir)) {
      // External market entry: fetch its archive and convert it into a Laji pack.
      // Three of them now — a skill folder set, a theme, or a client-side UI
      // plugin — and the source may be GitHub (commit-pinned) or npm (published).
      const plan = this.hub.remoteInstallPlan(id);
      if (plan !== null) {
        try {
          const built = await materializeRemotePack(entry, plan, pluginHubPackCacheDir());
          srcDir = built.dir;
        } catch (e) {
          // Remember the verdict so the market can stop offering install on this
          // row instead of making every click pay for the same download.
          if (e instanceof RemotePluginError && e.kind !== "download") {
            writeHubProbe(pluginHubCacheDir(), id, {
              kind: e.kind,
              reason: e.message,
              at: new Date().toISOString(),
              ref:
                plan.type === "npm"
                  ? plan.version
                  : plan.type === "release"
                    ? `${plan.tag}/${plan.asset}`
                    : plan.ref,
            });
          }
          throw e;
        }
      }
    }

    if (srcDir === null || !fs.existsSync(srcDir)) {
      const blocker = this.hub.installBlocker(id);
      throw new Error(blocker ?? `install source not available for ${id} (v1 supports bundled packs only)`);
    }

    return this.installFromDir(srcDir, skin, true, opts?.onProgress);
  }

  /**
   * Pre-flight a page of market rows: download + convert each repo *without*
   * registering anything, so the UI can show which rows are actually installable
   * before the user clicks. Converted packs stay in the cache, which makes the
   * subsequent install instant.
   *
   * Concurrency is deliberately low (3): the mirrors are shared proxies and a
   * burst of 24 parallel downloads gets rate-limited into timeouts, which would
   * show up as "unavailable" on rows that are perfectly fine.
   */
  async probeMarket(ids: string[], concurrency = 3): Promise<ProbeOutcome[]> {
    const view = await this.market(false);
    const byId = new Map(view.plugins.map((p) => [p.id, p]));
    const cacheRoot = pluginHubCacheDir();
    const packCache = pluginHubPackCacheDir();
    const queue = ids.slice(0, 40).filter((id) => {
      const entry = byId.get(id);
      if (entry === undefined) return false;
      // Bundled and source-less rows need no probing: one is local, the other
      // has nothing to fetch.
      if ((entry.installable ?? entry.catalog === "bundled") === false) return false;
      return this.hub.remoteInstallPlan(id) !== null;
    });

    const out: ProbeOutcome[] = [];
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = next++;
        if (index >= queue.length) return;
        const id = queue[index]!;
        const entry = byId.get(id)!;
        const plan = this.hub.remoteInstallPlan(id);
        if (plan === null) continue;
        out.push(await probeRemotePack(entry, plan, cacheRoot, packCache));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    return out;
  }

  /**
   * 详情弹窗的变更日志页签懒加载用：release 的下载量和 body。尽力而为，
   * 任何失败（网络、限流、tag 不存在）都返回 null，弹窗回退到仓库链接。
   */
  async releaseInfo(spec: { owner: string; repo: string; tag: string; asset: string }) {
    const url = `https://api.github.com/repos/${spec.owner}/${spec.repo}/releases/tags/${encodeURIComponent(spec.tag)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { Accept: "application/vnd.github+json" } });
      if (!res.ok) return null;
      const rel = (await res.json()) as {
        body?: unknown;
        html_url?: unknown;
        assets?: Array<{ name?: unknown; download_count?: unknown }>;
      };
      const asset = (rel.assets ?? []).find((a) => a.name === spec.asset);
      const notes = typeof rel.body === "string" ? rel.body : "";
      if (!asset && notes === "") return null;
      return {
        downloads: typeof asset?.download_count === "number" ? asset.download_count : 0,
        notes,
        url:
          typeof rel.html_url === "string"
            ? rel.html_url
            : `https://github.com/${spec.owner}/${spec.repo}/releases/tag/${spec.tag}`,
      };
    } catch {
      return null;
    }
  }

  async installFromPath(
    sourcePath: string,
    skin?: string,
    opts?: { onProgress?: (progress: DependencyProgress) => void },
  ): Promise<PluginActionResult> {
    const srcDir = path.resolve(sourcePath);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      throw new Error(`plugin directory not found: ${srcDir}`);
    }
    const manifestPath = path.join(srcDir, pluginManifestFileName());
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`missing ${pluginManifestFileName()} in ${srcDir}`);
    }
    return this.installFromDir(srcDir, skin, true, opts?.onProgress);
  }

  private async installFromDir(
    srcDir: string,
    skin?: string,
    installDeps = true,
    onProgress?: (progress: DependencyProgress) => void,
  ): Promise<PluginActionResult> {
    const manifest = parsePluginManifest(fs.readFileSync(path.join(srcDir, pluginManifestFileName()), "utf8"));
    const id = manifest.plugin.id;
    const version = manifest.plugin.version;
    const destDir = path.join(pluginsInstallRoot(), id, version);
    // 同版本重装要先清空：copyDirRecursive 只覆盖同名文件，新版里删掉的文件会一直
    // 赖在旧目录里（换过素材、去掉过模块的包，重装后行为还是旧的）。
    // 清不掉（同版本的常驻程序还占着目录）就退化成覆盖式安装：包里有的文件都会重写，
    // 只是包里已不存在的旧文件会留下。
    if (fs.existsSync(destDir)) removeDirWithRetry(destDir);
    try {
      copyDirRecursive(srcDir, destDir);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES") {
        // 盘上还开着同名程序时 Node 只给一句 `EBUSY: resource busy or locked, copyfile …`，
        // 看不出是“它还在跑”还是“磁盘坏了”。把能做的动作写进消息里。
        throw new Error(
          `插件 ${id} 的文件正被别的程序占用，先退出它再装：${err.message}`,
        );
      }
      throw e;
    }

    const reg = this.readRegistry();
    reg.installed[id] = {
      version,
      path: destDir,
      installedAt: new Date().toISOString(),
      contributions: { skills: [], mcp: [], rules: [], workbench: [], context_layers: [], experts: [], intro: [], tools: [] },
    };
    reg.enabled[id] = true;
    // UI 插件是「装进某个皮肤」的：安装即授权。皮肤优先用清单声明（包里自带皮，装它就装这层皮），
    // 未声明时才回落到调用方给的当下皮肤（兼容旧包）。
    const declaredSkin = (manifest.contributions?.workbench ?? [])
      .map((c) => (c.skin ?? "").trim())
      .find((s) => s !== "");
    // 包里带 `skin/` = 皮肤插件：把皮肤包落盘到 `<userData>/skins/<id>/` 并刷新包注册表，
    // 装完即可切换；卸载时（见 uninstall）连包一起删。
    let installedSkin: string | null = null;
    const skinSource = path.join(srcDir, "skin");
    if (this.opts.userDataDir && fs.existsSync(path.join(skinSource, "skin.json"))) {
      const res = installSkinPack(this.opts.userDataDir, skinSource);
      if (declaredSkin !== undefined && res.id !== declaredSkin) {
        // 清单声明的皮和包里带的不是同一张：别把错的包留在设置页里。
        deleteSkinPack(this.opts.userDataDir, res.id);
        syncPackSkinRegistry(this.opts.userDataDir);
        throw new Error(`skin pack id mismatch: manifest=${declaredSkin} pack=${res.id}`);
      }
      installedSkin = res.id;
      reg.skinPacks = { ...(reg.skinPacks ?? {}), [id]: res.id };
      syncPackSkinRegistry(this.opts.userDataDir);
    }
    const effectiveSkin = declaredSkin ?? installedSkin ?? undefined;
    const hasEntry = (manifest.contributions?.workbench ?? []).some((c) => (c.entry ?? "").trim() !== "");
    let boundSkin: string | null = null;
    if (hasEntry || effectiveSkin !== undefined) {
      const bound = { ...(reg.workbenchSkin ?? {}) };
      boundSkin = effectiveSkin ?? (skin && skin !== "default" ? skin : null);
      if (boundSkin !== null) bound[id] = boundSkin;
      else delete bound[id];
      reg.workbenchSkin = bound;
    }
    if (hasEntry) reg.workbenchTrusted = { ...(reg.workbenchTrusted ?? {}), [id]: true };
    const declaredIntro = (manifest.contributions?.intro ?? []).map((c) => c.id.trim()).find((v) => v !== "");
    if (declaredIntro !== undefined) {
      reg.intro = { ...(reg.intro ?? {}), [id]: declaredIntro };
    }
    // 重新装回来的内置包不再算「用户卸过」。
    if (reg.dismissed?.[id]) {
      const dismissed = { ...reg.dismissed };
      delete dismissed[id];
      reg.dismissed = dismissed;
    }
    // 重装 = 可能是新版本：之前那次把界面搞崩的记录作废，否则装回来也不加载。
    if (reg.webExtFailed?.[id] !== undefined) {
      const failed = { ...reg.webExtFailed };
      delete failed[id];
      reg.webExtFailed = failed;
    }
    this.writeRegistry(reg);

    const needsRestart = await this.applyContributions(id, destDir, installDeps, onProgress);
    // `plugins/<id>/<version>` 这套布局不会自己回收旧版本：桌宠一个版本就是 500MB，
    // 升几次就没人清得动。装成功后只留当前版本。删不掉（旧版本的常驻程序还把它
    // 当工作目录）不算失败——文件留着，安装本身已经成功。
    const leftover = this.pruneStaleVersions(id, version);
    return { id, enabled: true, needsRestart, skin: boundSkin, ...leftover };
  }

  async enable(
    id: string,
    opts?: { onProgress?: (progress: DependencyProgress) => void; installDeps?: boolean },
  ): Promise<PluginActionResult> {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    reg.enabled[id] = true;
    // 用户主动重新启用 = 明确要求再试一次。之前的运行期失败记录只在「重装」时
    // 清，光靠开关会一直卡在「未生效」——宿主修好之后就没法让它重载了。
    if (reg.webExtFailed?.[id] !== undefined) {
      const failed = { ...reg.webExtFailed };
      delete failed[id];
      reg.webExtFailed = failed;
    }
    this.writeRegistry(reg);
    // 启用 ≠ 重装：默认只把已经备好的贡献挂回去，依赖缺了就如实回话，由界面给
    // 「安装依赖」入口。替用户静默跑一次安装器，开关就变成了「点一下开始下载」。
    const wantsDeps = opts?.installDeps === true;
    const out: { deps?: EnsureDependenciesResult } = {};
    const needsRestart = await this.applyContributions(
      id,
      rec.path,
      wantsDeps,
      opts?.onProgress,
      out,
    );
    const deps = out.deps;
    return {
      id,
      enabled: true,
      needsRestart,
      ...(deps !== undefined && !deps.ok
        ? {
            deps: {
              ok: false,
              notes: deps.notes,
              ...(deps.error !== undefined ? { error: deps.error } : {}),
            },
          }
        : {}),
    };
  }

  disable(id: string): PluginActionResult {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    reg.enabled[id] = false;
    this.writeRegistry(reg);
    const needsRestart = this.revertContributions(id, rec);
    return { id, enabled: false, needsRestart };
  }

  /**
   * 唤起插件内嵌的独立客户端。`detached + unref`：它脱离宿主进程树运行，
   * 宿主退出不会连带杀掉它。找不到产物或入口缺失时抛错。
   */
  openStandalone(id: string, standaloneId?: string): { name: string; executable: string } {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    const list = normalizeContributions(rec.contributions).standalone ?? [];
    const target = standaloneId ? list.find((s) => s.id === standaloneId) : list[0];
    if (!target) throw new Error(`no standalone client for ${id}`);
    if (!target.executable || !fs.existsSync(target.executable)) {
      throw new Error(`standalone client entry missing: ${target.name}`);
    }
    // 同步校验执行位：缺失时直接抛给 IPC，由 renderer 弹错，别让进程静默起不来。
    try {
      fs.accessSync(target.executable, fs.constants.X_OK);
    } catch {
      throw new Error(`standalone client entry not executable: ${target.name}`);
    }
    const child = spawn(target.executable, target.args, {
      cwd: target.dir,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    // detached 进程脱离宿主进程树；异步 exec 失败（EACCES/ENOENT 等）只触发 error 事件，
    // 不接监听会变成 unhandled，这里记到主进程控制台兜底。
    child.on("error", (err) => {
      console.error(`[standalone] launch failed ${target.name}: ${err.message}`);
    });
    child.unref();
    return { name: target.name, executable: target.executable };
  }

  /** 插件登记的独立客户端条目（供卡片展示「打开客户端」入口）。 */
  standaloneOf(id: string): StandaloneInstalled[] {
    const rec = this.readRegistry().installed[id];
    if (!rec) return [];
    return normalizeContributions(rec.contributions).standalone ?? [];
  }

  /**
   * 这个插件**自带**的皮肤 id：`skinPacks` 里登记过的包，或清单 workbench 贡献声明的 `skin`。
   *
   * 不要用 `reg.workbenchSkin[id]` 代替：那张表还记着「这个界面插件被授权在哪个皮肤下生效」，
   * 装挂件时取的是当时的当前皮肤。把绑定当成自带皮肤，卸载任意界面插件都会把用户切回默认皮肤。
   */
  private providedSkinOf(id: string, rec: PluginInstalledRecord, reg: PluginsRegistryDoc): string | null {
    const packed = reg.skinPacks?.[id];
    if (packed) return packed;
    const declaredIn = (contributions: ReadonlyArray<{ skin?: string }> | undefined): string | undefined =>
      (contributions ?? []).map((c) => (c.skin ?? "").trim()).find((s) => s !== "");
    const declared = declaredIn(rec.contributions?.workbench);
    if (declared !== undefined) return declared;
    try {
      const manifest = parsePluginManifest(fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8"));
      return declaredIn(manifest.contributions?.workbench) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 删掉 `plugins/<id>/` 下除 `keepVersion` 之外的版本目录，让升级不留残骸。
   *
   * 返回值可直接展开进 `PluginActionResult`：Windows 下旧版本的常驻程序会把自己
   * 所在目录当 cwd，删不掉是常态，这一点只值得进日志，不值得让安装失败。
   */
  private pruneStaleVersions(
    id: string,
    keepVersion: string,
  ): { leftoverPath?: string; leftoverError?: string } {
    const root = path.join(pluginsInstallRoot(), id);
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      // 目录读不到就没有可清的，用不着在这里报错。
      return {};
    }
    for (const name of names) {
      if (name === keepVersion) continue;
      const dir = path.join(root, name);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const err = removeDirWithRetry(dir);
      if (err !== null) return { leftoverPath: dir, leftoverError: err.message };
    }
    return {};
  }

  uninstall(id: string): PluginActionResult {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    // 在删目录前算：自带皮要看清单，`rec.path` 下面已经没有文件了。
    const providedSkin = this.providedSkinOf(id, rec, reg);
    this.revertContributions(id, rec);
    // 删不掉也要把注册表收尾——早退会把「文件已删、插件还在列表里」这种半截状态
    // 留给下一次点击，错误还只是一句 EPERM。
    // 删的是 `plugins/<id>` 这个父目录，而不只是当前版本目录：升级过的插件会留下
    // 旧版本（桌宠一版 500MB），只删 rec.path 等于「卸载」完还占着盘。
    // rec.path 不在安装根下（内置包播种、手工指定路径）时仍然只删它自己。
    const installRoot = path.join(pluginsInstallRoot(), id);
    const purgeTarget =
      rec.path === installRoot || rec.path.startsWith(`${installRoot}${path.sep}`) ? installRoot : rec.path;
    const leftover = fs.existsSync(purgeTarget) ? removeDirWithRetry(purgeTarget) : null;
    // 皮肤插件带来的包一起带走：否则「卸载」只卸了插件壳，皮肤还留在设置页里。
    const installedSkin = reg.skinPacks?.[id];
    if (installedSkin && this.opts.userDataDir) {
      try {
        deleteSkinPack(this.opts.userDataDir, installedSkin);
        syncPackSkinRegistry(this.opts.userDataDir);
      } catch {
        // 包已被用户手动删掉：下次 skins:list 会自行收敛注册表。
      }
    }
    if (reg.skinPacks) {
      const storedSkinPacks = { ...reg.skinPacks };
      delete storedSkinPacks[id];
      reg.skinPacks = storedSkinPacks;
    }
    // 皮肤绑定一并清掉：否则卸载后同一 id 重装、或旧记录残留都会误导视觉插件过滤。
    const bound = { ...(reg.workbenchSkin ?? {}) };
    delete bound[id];
    reg.workbenchSkin = bound;
    const trusted = { ...(reg.workbenchTrusted ?? {}) };
    delete trusted[id];
    reg.workbenchTrusted = trusted;
    // 启动动画插件卸掉：把它的 intro 记录删掉，下次启动就没有可播的动画了。
    if (reg.intro?.[id] !== undefined || (rec.contributions.intro ?? []).length > 0) {
      const intro = { ...(reg.intro ?? {}) };
      delete intro[id];
      reg.intro = intro;
    }
    // 内嵌独立客户端产物一起带走：它落在插件目录之外的 apps/<id>/ 下，不删会随卸载留残骸。
    // 独立客户端是 detached 进程、宿主不持有句柄；还开着占目录时删不掉，按 leftover 记录。
    const standaloneRoot = path.join(pluginAppsInstallRoot(), id);
    if (fs.existsSync(standaloneRoot)) removeDirWithRetry(standaloneRoot);
    delete reg.installed[id];
    delete reg.enabled[id];
    // 内置包卸掉后记住，不要在下次启动被自动装回来。
    if (this.isBundledId(id)) reg.dismissed = { ...(reg.dismissed ?? {}), [id]: true };
    this.writeRegistry(reg);
    return {
      id,
      enabled: false,
      needsRestart: true,
      skin: providedSkin,
      ...(leftover !== null ? { leftoverPath: purgeTarget, leftoverError: leftover.message } : {}),
    };
  }

  private async applyContributions(
    id: string,
    packDir: string,
    installDeps = true,
    onProgress?: (progress: DependencyProgress) => void,
    /** 只读回执：启用路径要把「缺什么」交给界面，而不是自己抛。 */
    out?: { deps?: EnsureDependenciesResult },
  ): Promise<boolean> {
    const manifest = parsePluginManifest(fs.readFileSync(path.join(packDir, pluginManifestFileName()), "utf8"));
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) return false;
    rec.contributions = normalizeContributions(rec.contributions);

    // 安装前置先备齐，再谈贡献：装不上的插件不该显示成「装好了」——用户点进去发现
    // 工具是空白的，比安装当场失败更难懂。enable() 也走这里，靠 detect() 幂等。
    //
    // `installDeps === false` 只有一个入口：启动时自动播种内置包。那条路径不能替用户
    // 下载第三方软件，也不能因为缺依赖就把整个插件从列表里拿掉——工具空着、插件还在，
    // 用户点一下就装，这是可解释的；启动时静默装一个驱动不可解释。
    const deps = await ensureHostDependencies(manifest.dependencies, {
      install: installDeps,
      ...(onProgress !== undefined ? { onProgress } : {}),
    });
    if (out !== undefined) out.deps = deps;
    if (!deps.ok && installDeps) throw new Error(deps.error ?? "插件依赖准备失败");

    let needsRestart = deps.needsRestart;
    const skills: string[] = [];
    const mcpNames: string[] = [];
    const rules: string[] = [];
    const workbench: WorkbenchContribution[] = [];
    const contextLayers: string[] = [];
    const experts: string[] = [];

    for (const c of manifest.contributions?.skills ?? []) {
      const skillFile = path.join(packDir, c.path);
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, "utf8");
      const problem = validateSkill(raw);
      if (problem) throw new Error(problem);
      const parsed = parseSkill(raw);
      const name = parsed.front.name;
      const destDir = path.join(globalSkillsDir(), name);
      copyDirRecursive(path.dirname(skillFile), destDir);
      skills.push(name);
      this.markSkillEnabled(name);
    }

    for (const c of manifest.contributions?.mcp ?? []) {
      if (c.name.trim() === "") continue;
      // `command` / `args` 里的 `${node}` `${bridge}` `${plugin}` 在这里落到真实路径。
      const entry = mcpContributionToEntry(c, packDir);
      const text = formatSingleServerJson(c.name, entry);
      const result = this.mcpCustom.saveJson(text);
      if (result.needsRestart) needsRestart = true;
      mcpNames.push(c.name);
    }

    fs.mkdirSync(globalPluginRulesDir(), { recursive: true });
    for (const c of manifest.contributions?.rules ?? []) {
      const ruleFile = path.join(packDir, c.path);
      if (!fs.existsSync(ruleFile)) {
        throw new Error(`rule file not found: ${c.path}`);
      }
      const ext = path.extname(ruleFile).toLowerCase();
      if (ext !== ".mdc" && ext !== ".md") {
        throw new Error(`rule must be .mdc or .md: ${c.path}`);
      }
      const destName = ruleDestFileName(id, c.path);
      const dest = path.join(globalPluginRulesDir(), destName);
      fs.copyFileSync(ruleFile, dest);
      rules.push(destName);
    }

    for (const c of manifest.contributions?.workbench ?? []) {
      if (c.id.trim() === "") continue;
      // A declared entry is third-party code: it must exist, it must be a module we can
      // serve over laji-plugin://, and anything else is refused at install time.
      const entry = (c.entry ?? "").trim();
      if (entry !== "") {
        const entryFile = path.join(packDir, entry);
        if (!fs.existsSync(entryFile)) throw new Error(`workbench entry not found: ${entry}`);
        if (path.extname(entryFile).toLowerCase() !== ".js" && path.extname(entryFile).toLowerCase() !== ".mjs") {
          throw new Error(`workbench entry must be .js or .mjs: ${entry}`);
        }
      }
      workbench.push({ id: c.id, title: c.title ?? c.id, entry: entry.replace(/\\/g, "/"), skin: c.skin });
    }

    fs.mkdirSync(globalContextLayersDir(), { recursive: true });
    for (const c of manifest.contributions?.context_layers ?? []) {
      const layerFile = path.join(packDir, c.path);
      if (!fs.existsSync(layerFile)) throw new Error(`context layer file not found: ${c.path}`);
      const destName = contextLayerDestFileName(id, c.id);
      fs.copyFileSync(layerFile, path.join(globalContextLayersDir(), destName));
      contextLayers.push(destName);
    }

    fs.mkdirSync(globalExpertsDir(), { recursive: true });
    for (const c of manifest.contributions?.experts ?? []) {
      const expertFile = path.join(packDir, c.path);
      if (!fs.existsSync(expertFile)) throw new Error(`expert file not found: ${c.path}`);
      parseExpert(fs.readFileSync(expertFile, "utf8"));
      const destName = expertDestFileName(id, c.id);
      fs.copyFileSync(expertFile, path.join(globalExpertsDir(), destName));
      experts.push(destName);
    }

    const installedStandalone: StandaloneInstalled[] = [];
    for (const c of manifest.contributions?.standalone ?? []) {
      if (c.id.trim() === "") continue;
      // 平台不符的条目不是错误：一个包同时带多平台产物，别的平台那份安静跳过。
      if (!appMatchesPlatform(c.platform)) continue;
      const srcRel = expandAppTokens(c.dir, packDir).trim();
      const srcDir = path.join(packDir, srcRel);
      if (!fs.existsSync(srcDir)) continue;
      const destDir = path.join(pluginAppsInstallRoot(), id, c.id, manifest.plugin.version);
      if (fs.existsSync(destDir)) removeDirWithRetry(destDir);
      copyDirRecursive(srcDir, destDir);
      const executable = resolveStandaloneExecutable(destDir, (c.entry ?? "").trim());
      installedStandalone.push({
        id: c.id,
        name: (c.name ?? "").trim() || c.id,
        dir: destDir,
        executable,
        platform: platformTag(),
        args: c.args ?? [],
        icon: (c.icon ?? "").trim() || undefined,
      });
    }

    const contributions = {
      skills,
      mcp: mcpNames,
      rules,
      workbench,
      context_layers: contextLayers,
      experts,
      intro: (manifest.contributions?.intro ?? []).map((c) => c.id),
      // 桥接包的工具名（来自 `[x-dsh] bridge_tools`）：详情页据此列出「它带来了
      // 哪几只工具」，而不是只显示「MCP ×1」。
      tools: bridgeToolsFromManifest(fs.readFileSync(path.join(packDir, pluginManifestFileName()), "utf8")),
      standalone: installedStandalone,
    };
    // 上面的 `reg` 是 await 依赖之前读的快照，那时别的插件可能还没进表（或者正
    // 等着写自己那条）。整份写回会把它们抹掉，所以重读一次、只改自己这条记录：
    // 中间没有 await，读-改-写仍然是原子的。
    const fresh = this.readRegistry();
    const live = fresh.installed[id] ?? rec;
    live.contributions = contributions;
    fresh.installed[id] = live;
    this.writeRegistry(fresh);
    return needsRestart;
  }

  private revertContributions(id: string, rec: PluginInstalledRecord): boolean {
    let needsRestart = false;
    const contrib = normalizeContributions(rec.contributions);
    for (const name of contrib.mcp) {
      try {
        const r = this.mcpCustom.remove(name);
        if (r.needsRestart) needsRestart = true;
      } catch {
        /* already removed */
      }
    }
    for (const name of contrib.skills) {
      const dir = path.join(globalSkillsDir(), name);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      this.markSkillDisabled(name);
    }
    for (const fileName of contrib.rules) {
      const dest = path.join(globalPluginRulesDir(), fileName);
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
    }
    removeContextLayerFiles(contrib.context_layers);
    removeExpertFiles(contrib.experts);
    this.experts.clearActiveIfMissing();
    // 不抹 `rec.contributions`：`enabled` 已经把禁用插件挡在 visualPlugins() /
    // listWebExtensions() 之外，而这份清单是「这个包带来了什么」的账 —— 抹掉只会让
    // 禁用状态下的卡片和卸载确认框列不出条目。重新启用时 applyContributions() 会
    // 按清单整份重算，不依赖这里是否清空。
    const reg = this.readRegistry();
    if (reg.installed[id]) reg.installed[id] = rec;
    this.writeRegistry(reg);
    return needsRestart;
  }

  private markSkillEnabled(name: string): void {
    const regPath = skillsRegistryPath();
    const doc = readJsonFile<SkillsRegistryDoc>(regPath, { overrides: {}, installed: {} });
    doc.overrides[`global:${name}`] = { enabled: true };
    doc.installed[name] = { source: "market", installedAt: new Date().toISOString() };
    writeJsonFile(regPath, doc);
  }

  private markSkillDisabled(name: string): void {
    const regPath = skillsRegistryPath();
    const doc = readJsonFile<SkillsRegistryDoc>(regPath, { overrides: {}, installed: {} });
    doc.overrides[`global:${name}`] = { enabled: false };
    writeJsonFile(regPath, doc);
  }

  /**
   * Install directory of an **enabled** plugin, for the `laji-plugin://` scheme.
   * Disabled plugins are refused, so turning one off also cuts its assets off.
   */
  pluginRoot(id: string): string | null {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) return null;
    if (reg.enabled[id] === false) return null;
    return rec.path;
  }

  /**
   * Client-side UI plugins the renderer should load, in install order.
   *
   * These are external DSH plugins (widgets, pets, backgrounds) converted into
   * packs that ship a browser script. Laji serves that script over
   * `laji-plugin://` and starts it in the renderer; whatever the plugin wanted
   * from the DSH host is shimmed, not implemented — so they are opt-in per
   * install and dropped after a runtime failure.
   */
  listWebExtensions(): WebExtensionDto[] {
    const reg = this.readRegistry();
    const out: WebExtensionDto[] = [];
    for (const [id, rec] of Object.entries(reg.installed)) {
      if (reg.enabled[id] === false) continue;
      if (reg.webExtFailed?.[id] !== undefined) continue;
      const ext = readWebExtension(rec.path);
      if (ext === null) continue;
      out.push({
        id,
        name: ext.name,
        version: rec.version || ext.version,
        // The path rule lives in the protocol handler; keep the entry pack-relative
        // and let the scheme resolve it, so this never becomes a file:// escape.
        url: `${PLUGIN_SCHEME}://${id}/${ext.entry}`,
        loader: ext.loader,
        assetsDir: ext.assetsDir,
      });
    }
    return out;
  }

  /**
   * Record that an extension broke the renderer, so the next boot skips it.
   * Reinstalling clears the flag — a new version deserves a new chance.
   */
  markWebExtensionFailed(id: string, reason: string): void {
    const reg = this.readRegistry();
    if (!reg.installed[id]) return;
    reg.webExtFailed = {
      ...(reg.webExtFailed ?? {}),
      [id]: { at: new Date().toISOString(), reason: reason.slice(0, 400) },
    };
    this.writeRegistry(reg);
  }

  /** Approve (or revoke) injecting this plugin's client module into the renderer. */
  trustWorkbench(id: string, trusted: boolean, skin?: string): PluginActionResult {
    const reg = this.readRegistry();
    if (!reg.installed[id]) throw new Error(`plugin not installed: ${id}`);
    reg.workbenchTrusted = { ...(reg.workbenchTrusted ?? {}), [id]: trusted };
    // 授权 = 把这个界面插件装进用户当下的皮肤；撤销时一并清掉绑定。
    const bound = { ...(reg.workbenchSkin ?? {}) };
    if (trusted && skin) bound[id] = skin;
    else delete bound[id];
    reg.workbenchSkin = bound;
    this.writeRegistry(reg);
    return { id, enabled: reg.enabled[id] !== false, needsRestart: false };
  }

  /** Enabled plugins that inject a client module into the renderer. */
  visualPlugins(): VisualPluginDto[] {
    const reg = this.readRegistry();
    const out: VisualPluginDto[] = [];
    for (const [id, rec] of Object.entries(reg.installed)) {
      if (reg.enabled[id] === false) continue;
      if (reg.workbenchTrusted?.[id] !== true) continue;
      const skin = reg.workbenchSkin?.[id] ?? null;
      for (const c of normalizeContributions(rec.contributions).workbench) {
        if (c.entry === "") continue;
        out.push({ id, title: c.title, url: `${PLUGIN_SCHEME}://${id}/${c.entry}`, skin });
      }
    }
    return out;
  }

  private readRegistry(): PluginsRegistryDoc {
    return readRegistryDoc();
  }

  private writeRegistry(doc: PluginsRegistryDoc): void {
    fs.mkdirSync(path.dirname(pluginsRegistryPath()), { recursive: true });
    writeJsonFile(pluginsRegistryPath(), doc);
  }
}

/**
 * 启动动画是否该播：环境变量最优先（LAJI_SKIP_INTRO=1 永远跳过），
 * 否则**只有**注册表里那个声明了 `[[contributions.intro]]` 的插件确实装着并启用时才播。
 *
 * 没有「默认播放」兜底：动画装在创意工坊的市场里，由用户自己装，装完才播；
 * 没装 / 卸掉 / 停用一律不播。曾经的那条兜底（注册表没有 intro 记录就播）本意是让
 * 升级前的行为不变，实际效果是卸载过的用户也会被再播一段——正是要避免的那件事。
 * 内置包也不再播种它（见 `ensureBundledPlugins`）。
 *
 * 做成模块级函数是为了让主进程能在**插件播种之前**就决定播不播：动画窗口要抢在
 * 内置包复制 / 配置同步前面出现，那时代码里还没有 `PluginStore` 实例，而这个判定
 * 只需要那 3 KB 的注册表。
 */
export function shouldPlayStartupIntro(
  registryPath: string = pluginsRegistryPath(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.LAJI_SKIP_INTRO === "1") return false;
  const reg = readRegistryDoc(registryPath);
  return Object.keys(reg.intro ?? {}).some(
    (id) => reg.installed[id] !== undefined && reg.enabled[id] !== false,
  );
}

function readRegistryDoc(
  registryPath: string = pluginsRegistryPath(),
): PluginsRegistryDoc {
  return readJsonFile(registryPath, { installed: {}, enabled: {} });
}

/**
 * 环境变量里哪些值不能原样给用户看：按 key 名判，而不是瞎猜值。
 * `${env:FOO}` 这类指向用户环境的占位符不折，它本来就只是个名字。
 */
function redactEnv(env: Record<string, string>): Record<string, string> {
  const secret = /(key|token|secret|password|passwd|credential|auth|cookie)/i;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = secret.test(k) ? "***" : v;
  return out;
}

/** 贡献条目对应的包内文件；无正体的类别返回 null。 */
function contributionFile(
  packDir: string,
  kind: string,
  ref: string,
  c: NonNullable<PluginManifest["contributions"]>,
): string | null {
  const rel =
    kind === "skill" || kind === "rule" || kind === "workbench"
      ? ref
      : kind === "expert"
        ? (c.experts ?? []).find((e) => e.id === ref)?.path
        : kind === "contextLayer"
          ? (c.context_layers ?? []).find((e) => e.id === ref)?.path
          : undefined;
  if (rel === undefined || rel.trim() === "") return null;
  const abs = resolveInside(packDir, rel);
  return abs !== null && fs.existsSync(abs) ? abs : null;
}

/**
 * 逐条贡献明细：详情页要按「名字 + 一句话」列出来，卡片上的计数不够用。
 * 名称读包内文件的 frontmatter（技能/专家/上下文层都是同一套格式），读不到就退回 id。
 */
function contributionItems(packDir: string, m: PluginManifest, bridged: string[] = []): PluginContributionItem[] {
  const items: PluginContributionItem[] = [];
  const c = m.contributions ?? {};

  // 桥接工具：模型工具箱里真正多出来的那几只。名字就是调用名，别再加工。
  for (const name of bridged) {
    items.push({ kind: "tool", name, description: "", ref: `mcp:${name}` });
  }

  for (const entry of c.skills ?? []) {
    const rel = entry.path.replace(/\\/g, "/");
    const file = path.join(packDir, entry.path);
    const fallback = path.basename(path.dirname(rel)) || rel;
    items.push({
      kind: "skill",
      name: frontmatterField(file, ["name"]) || fallback,
      description: frontmatterField(file, ["description"]),
      ref: rel,
    });
  }

  for (const entry of c.experts ?? []) {
    const file = path.join(packDir, entry.path);
    items.push({
      kind: "expert",
      name: frontmatterField(file, ["name"]) || entry.id,
      description: frontmatterField(file, ["description"]),
      ref: entry.id,
    });
  }

  for (const entry of c.rules ?? []) {
    const file = path.join(packDir, entry.path);
    const base = path.basename(entry.path, path.extname(entry.path));
    items.push({
      kind: "rule",
      name: base.split(/[-_]/).filter(Boolean).join(" "),
      description: frontmatterField(file, ["description", "title"]),
      ref: entry.path,
    });
  }

  for (const entry of c.context_layers ?? []) {
    const file = path.join(packDir, entry.path);
    items.push({
      kind: "contextLayer",
      name: frontmatterField(file, ["name", "title"]) || entry.id,
      description: frontmatterField(file, ["description"]),
      ref: entry.id,
    });
  }

  for (const entry of c.mcp ?? []) {
    if (entry.name.trim() === "") continue;
    items.push({
      kind: "mcp",
      name: entry.name,
      description: "",
      ref: entry.url || entry.command || entry.transport || "stdio",
    });
  }

  for (const entry of c.workbench ?? []) {
    const skin = (entry.skin ?? "").trim();
    if (skin !== "") items.push({ kind: "skin", name: skin, description: "", ref: entry.id });
    // 无 entry = 纯皮肤插件，别再列一条「界面插件（待接入）」。
    if ((entry.entry ?? "").trim() === "") continue;
    items.push({
      kind: "workbench",
      name: entry.title ?? entry.id,
      description: "",
      ref: entry.entry ?? entry.id,
    });
  }

  for (const entry of c.intro ?? []) {
    items.push({ kind: "intro", name: entry.title ?? entry.id, description: "", ref: entry.id });
  }

  for (const entry of c.apps ?? []) {
    items.push({ kind: "app", name: entry.name ?? entry.id, description: "", ref: entry.command });
  }

  return items;
}

/** SKILL.md / 专家 .md 的 YAML frontmatter 单行字段（第一条命中的 key 生效）。 */
function frontmatterField(file: string, keys: string[]): string {
  let head: string;
  try {
    head = fs.readFileSync(file, "utf8").slice(0, 4000);
  } catch {
    return "";
  }
  const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const body = fm ? fm[1]! : head;
  for (const key of keys) {
    const hit = body.match(new RegExp(`^${key}\\s*:\\s*(.+)$`, "m"));
    if (!hit) continue;
    return hit[1]!.trim().replace(/^["']|["']$/g, "");
  }
  return "";
}

function normalizeContributions(raw: PluginInstalledRecord["contributions"] | undefined): PluginInstalledRecord["contributions"] {
  return {
    skills: raw?.skills ?? [],
    mcp: raw?.mcp ?? [],
    rules: raw?.rules ?? [],
    // Legacy records stored bare ids; they carry no entry module, so they stay inert
    // until the plugin is reinstalled.
    workbench: (raw?.workbench ?? []).map((c) =>
      typeof c === "string"
        ? { id: c, title: c, entry: "" }
        : { id: c.id, title: c.title ?? c.id, entry: c.entry ?? "", skin: c.skin },
    ),
    context_layers: raw?.context_layers ?? [],
    experts: raw?.experts ?? [],
    intro: raw?.intro ?? [],
    tools: raw?.tools ?? [],
    standalone: (raw?.standalone ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      dir: s.dir,
      executable: s.executable,
      platform: s.platform,
      args: s.args ?? [],
      icon: s.icon,
    })),
  };
}

function sameLaunchTarget(a: CursorMcpServerEntry | undefined, b: CursorMcpServerEntry): boolean {
  if (a === undefined) return false;
  const norm = (e: CursorMcpServerEntry): string =>
    JSON.stringify({
      command: e.command ?? "",
      args: e.args ?? [],
      env: Object.entries(e.env ?? {}).sort(([x], [y]) => x.localeCompare(y)),
      url: e.url ?? "",
    });
  return norm(a) === norm(b);
}

/**
 * 这条 MCP 贡献是不是**桥**（而非用户自己配的普通 server）。
 *
 * 判据是命令里带 `${node}` / `${python}` 占位符：它们由安装时展开成宿主运行时的
 * 绝对路径。只认 `${node}` 会让 AstrBot 插件（`${python}` + `${bridge-py}`）在
 * 启动重连与升级纠偏里被整批漏掉——装得上、重启后工具却没了。
 */
function isBridgeCommand(command: string | undefined): boolean {
  return /\$\{(?:node|python)\}/.test(command ?? "");
}

function mcpContributionToEntry(
  c: {
    transport?: string;
    url?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
  },
  pluginDir: string,
): CursorMcpServerEntry {
  const transport = (c.transport ?? "http").toLowerCase();
  if (transport === "stdio") {
    const expanded = expandMcpEntry(c, pluginDir);
    return {
      command: expanded.command,
      args: expanded.args,
      env: expanded.env,
      disabled: false,
    };
  }
  return {
    url: c.url ?? "",
    headers: {},
    disabled: false,
  };
}

/**
 * 在解盘后的产物目录里定位可执行入口。`entry` 显式给定时按它解析；否则按平台探测：
 * macOS → `*.app` bundle 内 `Contents/MacOS/<bin>`；Windows → 顶层 `*.exe`；
 * 其它 → 目录内第一个带执行位的文件。找不到返回 ""（卡片据此标不可用）。
 */
function resolveStandaloneExecutable(destDir: string, entry: string): string {
  const joinEntry = entry ? path.join(destDir, entry) : "";
  if (joinEntry && fs.existsSync(joinEntry)) return joinEntry;

  let names: string[] = [];
  try {
    names = fs.readdirSync(destDir);
  } catch {
    return "";
  }

  if (process.platform === "darwin") {
    const app = names.find((n) => n.endsWith(".app"));
    if (app) {
      const macosDir = path.join(destDir, app, "Contents", "MacOS");
      if (fs.existsSync(macosDir)) {
        const bins = fs.readdirSync(macosDir).filter((n) => {
          const p = path.join(macosDir, n);
          try {
            return fs.statSync(p).isFile();
          } catch {
            return false;
          }
        });
        if (bins.length > 0) return path.join(macosDir, bins[0]!);
      }
      return path.join(destDir, app);
    }
  }

  if (process.platform === "win32") {
    const exe = names.find((n) => n.toLowerCase().endsWith(".exe"));
    if (exe) return path.join(destDir, exe);
  }

  for (const n of names) {
    const p = path.join(destDir, n);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && (st.mode & 0o111) !== 0) return p;
    } catch {
      /* skip */
    }
  }
  return "";
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dest, name);
    if (fs.statSync(s).isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}
