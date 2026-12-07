// Plugin workshop (创意工坊): browse bundled/remote catalog, install, enable, uninstall.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { confirmDialog } from "./confirmBus";
import { PluginDetailDialog } from "./PluginDetailDialog";
import { PluginSourcesDialog } from "./PluginSourcesDialog";

import { expandInstallJob, hasRunningInstallJob, isInstallingId, startInstallJob, useInstallJob } from "../install-job-store";
import type {
  PluginCard,
  PluginHubSourceStatus,
  PluginListView,
  PluginMarketEntry,
  PluginMarketView,
  PluginProbeResult,
} from "../../shared/desktop-messages";
import { isVersionNewer } from "../../shared/plugin-version";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { OFFICIAL_SOURCE_KEY, sourceAbbr, sourceHue } from "../source-badge";
import { categoryLabel, formatStars, unavailableText } from "../plugin-meta";
import { currentWorkbenchSkin, reloadVisualPlugins, WEB_EXT_STATUS_EVENT } from "../visual-plugins";

interface Props {
  onNotify(level: "info" | "error", message: string): void;
  /** 当前生效的皮肤 id，卸载时判断要不要回落默认。 */
  workbenchSkin?: string;
  /** 装/卸插件需要切换皮肤时由宿主落盘（走 settings:set 那条链路）。 */
  onApplySkin?(skin: string): void;
}

type View = "market" | "installed";

/** Tiles per page — external markets carry 10k+ entries, so the grid is paged. */
const PAGE_SIZE = 24;

/**
 * Market categories arrive as ids (`tools`, `ai_tools`, …) from DSH/AstrBot and
 * as plain Chinese words from the bundled catalog; the shared helper renders
 * unknown ids verbatim, which keeps them readable instead of hidden.
 */

function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function pluginIconLetter(name: string): string {
  const parts = name.split(/[\s.-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

/**
 * Market pager. The page box is editable because a 11k-entry market is ~480
 * pages — stepping through it one click at a time is useless. The draft keeps
 * the box free while typing and only navigates on Enter/blur.
 */
function MarketPager(props: {
  page: number;
  pages: number;
  total: number;
  onGo(page: number): void;
  t: ReturnType<typeof useT>;
}) {
  const { page, pages, total, onGo, t } = props;
  const [draft, setDraft] = useState(String(page));
  useEffect(() => setDraft(String(page)), [page]);

  const commit = (raw: string) => {
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) {
      setDraft(String(page));
      return;
    }
    const next = Math.min(pages, Math.max(1, n));
    setDraft(String(next));
    if (next !== page) onGo(next);
  };

  return (
    <div className="nd-workshop-pager">
      <button
        type="button"
        className="nd-workshop-pagerbtn prev"
        disabled={page <= 1}
        aria-label={t("workshop.page.prev")}
        title={t("workshop.page.prev")}
        onClick={() => onGo(page - 1)}
      >
        <Icon name="chevron" size={12} />
      </button>
      <input
        className="nd-workshop-pagerinput"
        value={draft}
        inputMode="numeric"
        aria-label={t("workshop.page.jump")}
        onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ""))}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
        }}
      />
      <span className="nd-workshop-pagerof">{t("workshop.page.of", { pages })}</span>
      <button
        type="button"
        className="nd-workshop-pagerbtn"
        disabled={page >= pages}
        aria-label={t("workshop.page.next")}
        title={t("workshop.page.next")}
        onClick={() => onGo(page + 1)}
      >
        <Icon name="chevron" size={12} />
      </button>
      <span className="nd-workshop-pagertotal">{t("workshop.page.total", { count: total })}</span>
    </div>
  );
}
export function WorkshopView({ onNotify, workbenchSkin, onApplySkin }: Props) {
  const t = useT();
  const [view, setView] = useState<View>("market");
  const [installed, setInstalled] = useState<PluginListView | null>(null);
  const [market, setMarket] = useState<PluginMarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  /** 当前安装任务在模块级 store（`../install-job-store`）里，跨菜单常驻；
   *  弹框和右下角卡片由 App 根部的 `InstallJobOverlays` 统一渲染。
   *  同时装多个插件时这里是一串任务，每条按 id 认领自己那一条。 */
  const { jobs: installJobs } = useInstallJob();
  const installingIds = useMemo(
    () => new Set(installJobs.filter((j) => j.phase === "running").map((j) => j.id)),
    [installJobs],
  );
  const [toggling, setToggling] = useState<string | null>(null);
  /**
   * 开关的乐观态。受控 checkbox 在请求回来前会先把用户那一下弹回去，配上
   * `.nd-switch-track::after` 的 0.15s 过渡，看起来就是“点一下抖两下”。
   * 这里先按用户点的方向画出来，等新清单到手再交回 card.enabled。
   */
  const [pendingEnabled, setPendingEnabled] = useState<Record<string, boolean>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [sourceSel, setSourceSel] = useState<string | null>(null);
  const [categorySel, setCategorySel] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** 1-based page index; filters reset it to 1. */
  const [page, setPage] = useState(1);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // 点开卡片：已装给 card，市场给 entry（probe 带上卡片的预检结论，免得弹窗里又给一个能点的安装）。
  const [detail, setDetail] = useState<{
    card?: PluginCard;
    entry?: PluginMarketEntry;
    probe?: PluginProbeResult | "checking";
  } | null>(null);
  /**
   * Pre-flight verdicts for the rows on screen. Most of the DSH market belongs to
   * another app's runtime; finding that out *after* clicking install is what made
   * the ＋ look broken. Probing a page up front moves the answer to the tile.
   */
  /** 当前安装任务的进度在模块级 store（`../install-job-store`）里，跨菜单常驻；
   *  弹框和右下角卡片由 App 根部的 `InstallJobOverlays` 统一渲染。 */

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const refresh = useCallback((force = false) => {
    setError(null);
    return Promise.all([invoke("plugins:list", {}), invoke("plugins:market", { refresh: force })]).then(
      ([list, mkt]) => {
        setInstalled(list);
        setMarket(mkt);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  /** Re-fetch every catalog from the sources dialog (per-row 重新检测). */
  const retrySources = useCallback(() => {
    setBusy(true);
    void refresh(true).finally(() => setBusy(false));
  }, [refresh]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 界面插件的加载结论是异步产出的（失败要在 apply 里才暴露）。加载器跑完会
  // 广播一次，这里只重读已安装清单，不重拉市场。
  useEffect(() => {
    const onStatus = (): void => {
      void invoke("plugins:list", {}).then(setInstalled, () => {
        /* 读不到就维持原样 */
      });
    };
    window.addEventListener(WEB_EXT_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(WEB_EXT_STATUS_EVENT, onStatus);
  }, []);

  const installedById = useMemo(() => {
    const map = new Map<string, PluginCard>();
    for (const p of installed?.plugins ?? []) map.set(p.id, p);
    return map;
  }, [installed]);

  /** 已装插件在目录里的那一条：详情弹窗装前装后共用一套布局，装后靠它继续给预览图和发布说明。 */
  const marketById = useMemo(() => {
    const map = new Map<string, PluginMarketEntry>();
    for (const p of market?.plugins ?? []) map.set(p.id, p);
    return map;
  }, [market]);

  /** Source match only (query/category ignored) — keeps the category order and
   *  the per-source numbers stable while a search is being typed. */
  const sourceAll = useMemo(
    () => (market?.plugins ?? []).filter((p) => sourceSel === null || (p.source ?? OFFICIAL_SOURCE_KEY) === sourceSel),
    [market, sourceSel],
  );

  /** Everything the search box matches, across all sources: the left panel's
   *  source counts (and its 全部 row) are read from this, so every number in the
   *  UI narrows together with the query instead of staying at market totals. */
  const queryOnly = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return market?.plugins ?? [];
    return (market?.plugins ?? []).filter(
      (p) =>
        p.id.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        (p.publisher?.toLowerCase() ?? "").includes(q),
    );
  }, [market, query]);

  /** Selected source ∩ query — what the grid and the category counts show. */
  const sourceScoped = useMemo(
    () => (sourceSel === null ? queryOnly : queryOnly.filter((p) => (p.source ?? OFFICIAL_SOURCE_KEY) === sourceSel)),
    [queryOnly, sourceSel],
  );

  const filteredMarket = useMemo(
    () =>
      sourceScoped
        .filter((p) => categorySel === null || p.category === categorySel)
        .sort((a, b) => {
          const ao = a.order ?? Number.MAX_SAFE_INTEGER;
          const bo = b.order ?? Number.MAX_SAFE_INTEGER;
          if (ao !== bo) return ao - bo;
          if (a.featured !== b.featured) return a.featured ? -1 : 1;
          return a.name.localeCompare(b.name);
        }),
    [sourceScoped, categorySel],
  );

  const pageCount = Math.max(1, Math.ceil(filteredMarket.length / PAGE_SIZE));
  // Filters can shrink the result under the current page: clamp instead of
  // rendering an empty grid.
  const currentPage = Math.min(page, pageCount);

  /**
   * No probe on render.
   *
   * The market used to probe every visible row, which downloads up to 24 whole
   * plugin repos per page through a shared mirror and unpacks each one — opening
   * the market on a slow network looked like a freeze, and the pack cache grew to
   * hundreds of MB for repos nobody installed. The verdict now comes from the
   * reason main stored on an earlier attempt, or from the install itself: install
   * fetches the pack anyway and reports the failure in place.
   */
  const probeOf = useCallback(
    (entry: PluginMarketEntry): PluginProbeResult | "checking" | undefined => {
      if (entry.unavailableReason !== undefined) {
        return { id: entry.id, ok: false, kind: entry.unavailableKind, reason: entry.unavailableReason };
      }
      return undefined;
    },
    [],
  );

  useEffect(() => {
    setPage(1);
  }, [query, sourceSel, categorySel]);

  /** Category chips: counts come from the current search, ordering from the
   *  source as a whole — so typing narrows the numbers without reshuffling the
   *  strip under the pointer. */
  const categoryOptions = useMemo(() => {
    const rank = new Map<string, number>();
    for (const p of sourceAll) {
      if (!p.category) continue;
      rank.set(p.category, (rank.get(p.category) ?? 0) + 1);
    }
    const counts = new Map<string, number>();
    for (const p of sourceScoped) {
      if (!p.category) continue;
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => (rank.get(b[0]) ?? 0) - (rank.get(a[0]) ?? 0) || b[1] - a[1])
      .map(([key, count]) => ({ key, count }));
  }, [sourceAll, sourceScoped]);

  // A category from the previous source may not exist in the new one.
  useEffect(() => {
    if (categorySel === null) return;
    if (!categoryOptions.some((c) => c.key === categorySel)) setCategorySel(null);
  }, [categoryOptions, categorySel]);

  const goPage = (next: number) => {
    setPage(next);
    // Jump back to the top of the grid: the scroller is an ancestor, not the grid.
    let node: HTMLElement | null = gridRef.current?.parentElement ?? null;
    while (node && node !== document.body) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === "auto" || overflow === "scroll") {
        node.scrollTop = 0;
        break;
      }
      node = node.parentElement;
    }
  };

  /** Left-panel rows: official source first, then configured sources in priority order.
   *  Counts follow the search box (queryOnly), so a search narrows every row. */
  const sourceOptions = useMemo(() => {
    const statuses = market?.remote.sources ?? [];
    const counts = new Map<string, number>();
    for (const p of queryOnly) {
      const key = p.source ?? OFFICIAL_SOURCE_KEY;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const options: { key: string; label: string; status: PluginHubSourceStatus | null; count: number }[] = statuses.map(
      (status) => ({
        key: status.name,
        // Same display name as the 「管理来源」 dialog, so one source never has
        // two different labels (badge letters already come from the key).
        label: status.name === OFFICIAL_SOURCE_KEY ? t("workshop.sources.officialName") : status.name,
        status,
        count: counts.get(status.name) ?? 0,
      }),
    );
    // Bundled-only packs land on the official row even when no status carries it.
    const officialCount = counts.get(OFFICIAL_SOURCE_KEY) ?? 0;
    if (!options.some((o) => o.key === OFFICIAL_SOURCE_KEY) && officialCount > 0) {
      options.unshift({
        key: OFFICIAL_SOURCE_KEY,
        label: t("workshop.sources.officialName"),
        status: null,
        count: officialCount,
      });
    }
    // 「Laji 官方」固定排第一：内置包的家不该跟着自定义源增删在列表里漂移，
    // 剩下的按市场源自己的顺序（稳定排序，不打乱同级的相对位置）。
    options.sort((a, b) => {
      if (a.key === OFFICIAL_SOURCE_KEY) return -1;
      if (b.key === OFFICIAL_SOURCE_KEY) return 1;
      return 0;
    });
    return options;
  }, [market, queryOnly, t]);

  const pickSource = (key: string) => setSourceSel((prev) => (prev === key ? null : key));

  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (installed?.plugins ?? []).filter((p) => {
      if (q === "") return true;
      return p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q);
    });
  }, [installed, query]);

  const runAction = async (run: () => Promise<void>) => {
    setBusy(true);
    try {
      await run();
      refresh();
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 装完插件后跟到它声明的皮肤；卸载掉当前皮肤时回落默认。 */
  const applySkinFrom = (skin: string | null | undefined) => {
    if (!skin || !onApplySkin) return;
    if (skin === (workbenchSkin ?? "default")) return;
    onApplySkin(skin);
    onNotify("info", t(skin === "default" ? "workshop.skinReset" : "workshop.skinSwitched"));
  };

  /**
   * Rows with no downloadable source (npm-only entries, catalogs without repos):
   * all Laji can do is open their page. Everything else installs for real —
   * main fetches the repo and converts its SKILL.md folders into a Laji plugin.
   */
  const openRepo = (entry: PluginMarketEntry) => {
    if (entry.homepage === "") {
      onNotify("error", t("workshop.market.noRepo"));
      return;
    }
    void invoke("shell:openExternal", { url: entry.homepage });
  };

  /** Guard at the one choke point: only rows with a real source go through
   *  `plugins:install` (bundled pack or a convertible GitHub repo). */
  const install = (entry: PluginMarketEntry) => {
    const probe = probeOf(entry);
    // A known-unsupported repo: say why in place instead of paying for the
    // download again just to land on the same error.
    if (probe !== undefined && probe !== "checking" && !probe.ok) {
      onNotify("error", unavailableText(probe.kind, probe.reason, t));
      return;
    }
    if (!(entry.installable ?? entry.catalog === "bundled")) {
      openRepo(entry);
      return;
    }
    // External packs come down over a mirror: tell the user why the click sits
    // there for ten-odd seconds instead of looking dead.
    if (entry.catalog === "remote") onNotify("info", t("workshop.market.fetching"));
    // 同一张卡片已经在装（并发时又点了一次）：交给已经在跑的那一次，不开第二个任务。
    if (isInstallingId(entry.id)) return;
    // 先把名字放进任务里：主进程的事件只带 id，卡片和弹框的标题得靠这里带上。
    startInstallJob(entry.id, entry.name);
    // 这里刻意不借 `runAction`：它会把工坊锁成 busy，而一次安装可能跑好几分钟——
    // 那把锁会把其他卡片的「＋」一起按住，并发安装就无从谈起。
    void (async () => {
      try {
        const res = await invoke("plugins:install", { id: entry.id, skin: currentWorkbenchSkin() });
        // 装完不再在这里弹 toast：弹框 / 右下角回执已经报过了。
        applySkinFrom(res.skin);
        // 界面插件装完即注入到当前皮肤，无需再单独授权。
        void reloadVisualPlugins();
        // 还有别的任务在跑就留在市场页：装完一个就把人踢到「已安装」，
        // 剩下那几个根本点不到。
        if (!hasRunningInstallJob(entry.id)) setView("installed");
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        refresh();
      }
    })();
  };

  const toggleEnabled = (card: PluginCard, enabled: boolean) => {
    // 请求在路上时再点就忽略，别堆第二次：开关不在待定期间置灰（置灰会让
    // track 暗一下再回来，看着就是“抖”），所以这里自己把关。
    if (toggling === card.id) return;
    setToggling(card.id);
    setPendingEnabled((cur) => ({ ...cur, [card.id]: enabled }));
    void (async () => {
      try {
        if (!enabled) {
          await invoke("plugins:disable", { id: card.id });
          onNotify("info", t("workshop.disabled", { name: card.name }));
        } else {
          // 开关只“挂回贡献”：主进程只做检测，不跑安装器。缺依赖就先问一句，
          // 用户点了「安装依赖」才真的下载——否则这个开关看起来就是在重装插件。
          const res = await invoke("plugins:enable", { id: card.id });
          const missing = res.deps !== undefined && !res.deps.ok ? res.deps : null;
          if (missing !== null) {
            const install = await confirmDialog({
              title: t("workshop.enable.depsTitle", { name: card.name }),
              message: t("workshop.enable.depsMessage", {
                name: card.name,
                deps: missing.notes.join("；") || missing.error || "",
              }),
              confirmLabel: t("workshop.enable.depsInstall"),
              cancelLabel: t("workshop.enable.depsSkip"),
            });
            if (install) {
              // 这一次才真的装：先把名字放进任务里，进度弹框才有标题可用。
              startInstallJob(card.id, card.name, "enable");
              const done = await invoke("plugins:enable", { id: card.id, installDeps: true });
              applySkinFrom(done.skin);
            }
          }
          onNotify("info", t("workshop.enabled", { name: card.name }));
        }
        // 先把新清单拿到手，再撤销乐观态：反过来会看到开关先弹回旧位置。
        await refresh();
        // 视觉插件按新的启用状态重新挂一轮，不必重启应用。
        void reloadVisualPlugins();
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
        await refresh();
      } finally {
        setPendingEnabled((cur) => {
          const next = { ...cur };
          delete next[card.id];
          return next;
        });
        setToggling((cur) => (cur === card.id ? null : cur));
      }
    })();
  };

  const uninstallItems = (card: PluginCard): string[] => {
    const items: string[] = [];
    if (card.skillCount > 0) items.push(t("workshop.contrib.skills", { count: card.skillCount }));
    if (card.mcpCount > 0) items.push(t("workshop.contrib.mcp", { count: card.mcpCount }));
    if (card.ruleCount > 0) items.push(t("workshop.contrib.rules", { count: card.ruleCount }));
    if (card.expertCount > 0) items.push(t("workshop.contrib.experts", { count: card.expertCount }));
    if (card.contextLayerCount > 0)
      items.push(t("workshop.contrib.contextLayers", { count: card.contextLayerCount }));
    if (card.workbenchCount > 0)
      items.push(t("workshop.contrib.workbenchPending", { count: card.workbenchCount }));
    if (card.introCount > 0) items.push(t("workshop.contrib.intro"));
    for (const skin of card.workbenchSkins ?? []) {
      items.push(t("workshop.uninstall.itemSkin", { skin }));
    }
    return items;
  };

  const uninstall = async (card: PluginCard) => {
    const items = uninstallItems(card);
    const ok = await confirmDialog({
      title: t("workshop.uninstall"),
      message: items.length
        ? t("workshop.uninstall.confirm", { name: card.name, items: items.join("、") })
        : t("workshop.uninstall.confirmPlain", { name: card.name }),
      confirmLabel: t("workshop.uninstall"),
      danger: true,
    });
    if (!ok) return;
    await runAction(async () => {
      const res = await invoke("plugins:uninstall", { id: card.id });
      onNotify("info", t("workshop.uninstalled", { name: card.name }));
      // 启动动画插件卸掉后，视频下次启动就不播了，当场说一声，免得他以为丢了。
      if (card.introCount > 0) onNotify("info", t("workshop.intro.off"));
      // 正用着这个插件带的皮肤：卸载即回落默认皮肤，不留一张没有插件的空皮。
      applySkinFrom(res.skin && res.skin === (workbenchSkin ?? "default") ? "default" : null);
      void reloadVisualPlugins();
    });
  };

  const openStandalone = async (card: PluginCard, standaloneId?: string) => {
    try {
      const res = await invoke("plugins:openStandalone", { id: card.id, standaloneId });
      onNotify("info", t("workshop.standalone.opened", { name: res.name }));
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    }
  };

  const sideload = async () => {
    try {
      const picked = await invoke("plugins:pickInstall", {});
      if (!picked) return;
      setBusy(true);
      const res = await invoke("plugins:installPath", { sourcePath: picked, skin: currentWorkbenchSkin() });
      onNotify("info", t("workshop.installed", { name: res.id }));
      applySkinFrom(res.skin);
      refresh();
      void reloadVisualPlugins();
      setView("installed");
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const installedCount = installed?.plugins.length ?? 0;

  return (
    <div className="nd-page nd-skills-hub nd-workshop-hub">
      <header className="nd-workshop-head">
        <h1 className="nd-workshop-title">{t("workshop.title")}</h1>
      </header>

      <div className="nd-skills-hub-top">
        <div className="nd-cap-hub-search nd-skills-hub-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder={t("workshop.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("workshop.search")}
          />
        </div>
        <div className="nd-segmented nd-cap-hub-segment" role="tablist" aria-label={t("workshop.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={view === "market"}
            className={view === "market" ? "active" : ""}
            onClick={() => setView("market")}
          >
            {t("workshop.tab.market")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "installed"}
            className={view === "installed" ? "active" : ""}
            onClick={() => setView("installed")}
          >
            {t("workshop.tab.installed")}
            <span className="nd-cap-hub-badge">{installedCount}</span>
          </button>
        </div>
        <div className="nd-skills-hub-top-actions">
          <div className="nd-topbar-more" ref={menuRef}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              title={t("workshop.menu")}
              aria-label={t("workshop.menu")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Icon name="settings" size={14} />
            </button>
            {menuOpen && (
              <div className="nd-topbar-more-pop" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="nd-topbar-more-item"
                  onClick={() => {
                    setMenuOpen(false);
                    void sideload();
                  }}
                >
                  <Icon name="attach" size={14} />
                  <span>{t("workshop.menu.loadFromDisk")}</span>
                </button>
              </div>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("workshop.refresh")} onClick={() => refresh(true)}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </div>

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : installed === null || market === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : view === "installed" ? (
        <InstalledPlugins
          cards={filteredInstalled}
          toggling={toggling}
          pendingEnabled={pendingEnabled}
          onBrowse={() => setView("market")}
          onToggle={toggleEnabled}
          onUninstall={uninstall}
          onOpenStandalone={openStandalone}
          onOpen={(card) => setDetail({ card, entry: marketById.get(card.id) })}
          t={t}
        />
      ) : (
        <div className="nd-skills-market-layout">
          <aside className="nd-workshop-srcpanel" aria-label={t("workshop.src.filter")}>
            <h3 className="nd-workshop-srcpanel-title">{t("workshop.src.filter")}</h3>
            <button
              type="button"
              className={`nd-workshop-srcrow${sourceSel === null ? " on" : ""}`}
              onClick={() => setSourceSel(null)}
            >
              <svg className="nd-workshop-srcall" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
                <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
                <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
                <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
              </svg>
              <span className="nd-workshop-srclabel">{t("workshop.src.all")}</span>
              <span className="nd-workshop-srccount">{queryOnly.length}</span>
            </button>
            {sourceOptions.map((opt) => {
              const failed = Boolean(opt.status && !opt.status.ok && !opt.status.fromCache);
              const cached = Boolean(opt.status?.fromCache);
              const hint = opt.status
                ? failed
                  ? `${t("workshop.src.failed")}: ${opt.status.error ?? ""}`
                  : cached
                    ? `${opt.status.url} · ${t("workshop.src.cached")}`
                    : opt.status.url
                : t("workshop.src.officialHint");
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`nd-workshop-srcrow${sourceSel === opt.key ? " on" : ""}${opt.count === 0 ? " zero" : ""}`}
                  title={hint}
                  onClick={() => pickSource(opt.key)}
                >
                  <span className="nd-workshop-srcsq" style={{ ["--src-h" as string]: `${sourceHue(opt.key)}` }} aria-hidden>
                    {sourceAbbr(opt.key)}
                  </span>
                  <span className="nd-workshop-srclabel">{opt.label}</span>
                  {failed ? <span className="nd-workshop-srcwarn" aria-hidden /> : null}
                  <span className="nd-workshop-srccount">{opt.count}</span>
                </button>
              );
            })}
            <div className="nd-workshop-srcfoot">
              <button
                type="button"
                className="nd-workshop-srclink"
                disabled={busy}
                onClick={() => setSourcesOpen(true)}
              >
                <Icon name="layers" size={13} />
                {t("workshop.src.manage")}
              </button>
            </div>
          </aside>

          <div className="nd-skills-market-main">
            {/* Categories ride the same chip strip as 技能库 (one horizontal row
                with counts) instead of a second column in the left panel: with
                11k entries the category list is long, and the panel already
                carries the source list. */}
            {/* Keep the strip while a category is active even when the search
                leaves only one: otherwise the filter would have no way back. */}
            {categoryOptions.length > 1 || categorySel !== null ? (
              <div className="nd-skills-category-scroll" role="tablist" aria-label={t("workshop.cat.title")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={categorySel === null}
                  className={`nd-skills-category-tab${categorySel === null ? " active" : ""}`}
                  onClick={() => setCategorySel(null)}
                >
                  {t("workshop.cat.all")}
                  <span className="nd-skills-category-count">{sourceScoped.length}</span>
                </button>
                {categoryOptions.map((cat) => (
                  <button
                    key={cat.key}
                    type="button"
                    role="tab"
                    aria-selected={categorySel === cat.key}
                    className={`nd-skills-category-tab${categorySel === cat.key ? " active" : ""}`}
                    onClick={() => setCategorySel((prev) => (prev === cat.key ? null : cat.key))}
                  >
                    {categoryLabel(cat.key, t)}
                    <span className="nd-skills-category-count">{cat.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {filteredMarket.length === 0 ? (
              <div className="nd-page-empty nd-skills-market-empty">
                <p>{(market?.plugins.length ?? 0) === 0 ? t("workshop.market.empty") : t("workshop.noMatch")}</p>
              </div>
            ) : (
              <>
                <div className="nd-skills-tile-grid" ref={gridRef}>
                  {filteredMarket.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map((entry) => (
                    <MarketPluginTile
                      key={entry.id}
                      entry={entry}
                      installed={installedById.get(entry.id)}
                      probe={probeOf(entry)}
                      onInstall={() => install(entry)}
                      busy={busy}
                      installing={installingIds.has(entry.id)}
                      onViewProgress={() => expandInstallJob(entry.id)}
                      onOpenRepo={() => openRepo(entry)}
                      onOpen={() => setDetail({ entry, card: installedById.get(entry.id), probe: probeOf(entry) })}
                      t={t}
                    />
                  ))}
                </div>
                {pageCount > 1 ? (
                  <MarketPager
                    page={currentPage}
                    pages={pageCount}
                    total={filteredMarket.length}
                    onGo={goPage}
                    t={t}
                  />
                ) : null}
              </>
            )}
          </div>
        </div>
      )}
      {sourcesOpen ? (
        <PluginSourcesDialog
          busy={busy}
          statuses={market?.remote.sources ?? []}
          onClose={() => setSourcesOpen(false)}
          // The dialog writes through on every edit; reload the market behind it.
          // refresh:false keeps the per-source TTL cache (only new URLs go out).
          onSaved={() => refresh(false)}
          onRetry={retrySources}
          onNotify={onNotify}
        />
      ) : null}
      {detail ? (
        <PluginDetailDialog
          card={detail.card}
          entry={detail.entry}
          probe={detail.probe}
          busy={busy}
          onClose={() => setDetail(null)}
          onOpenRepo={detail.entry ? () => openRepo(detail.entry!) : undefined}
          onInstall={
            detail.entry
              ? () => {
                  const entry = detail.entry!;
                  setDetail(null);
                  install(entry);
                }
              : undefined
          }
          onUninstall={
            detail.card
              ? () => {
                  const card = detail.card!;
                  setDetail(null);
                  void uninstall(card);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

function MarketPluginTile({
  entry,
  installed,
  probe,
  busy,
  installing,
  onViewProgress,
  onInstall,
  onOpenRepo,
  onOpen,
  t,
}: {
  entry: PluginMarketEntry;
  installed?: PluginCard;
  probe?: PluginProbeResult | "checking";
  busy: boolean;
  /** 这个插件正在安装（任务还在跑）：＋ 变成安装中图标，点开看进度。 */
  installing: boolean;
  onViewProgress(): void;
  onInstall(): void;
  onOpenRepo(): void;
  onOpen(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const isInstalled = Boolean(installed);
  // 装了，但市场里这一版更新 → 按钮变成「更新」。反向不比：用户自己装了个
  // 比市场新的版本（本地构建 / 别处拿的包）时不能标成可更新，那等于劝人降级。
  const canUpdate = installed !== undefined && isVersionNewer(entry.version, installed.version);
  // 已安装且已是最新才锁住；有更新时必须能点，否则用户只能先去卸载。
  const installLocked = isInstalled && !canUpdate;
  // External rows are installable when the index points at a fetchable repo — main
  // downloads it and converts its SKILL.md folders (or its theme tokens) into a
  // real Laji pack. Only rows with no source at all stay browse-only (repo link).
  const installable = entry.installable ?? entry.catalog === "bundled";
  const verdict = probe !== undefined && probe !== "checking" && !probe.ok ? probe : null;
  const checking = probe === "checking";
  const reason = verdict ? unavailableText(verdict.kind, verdict.reason, t) : "";

  return (
    <article
      className={`nd-skill-tile nd-skill-tile-market clickable${verdict ? " unavailable" : ""}`}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button, a, input, label")) return;
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      {(() => {
        const media = entry.preview;
        if (!media) return null;
        const video = media.videos?.[0] ?? media.video;
        const image = media.images?.[0] ?? media.image;
        if (video) {
          return <video className="nd-skill-tile-preview" src={video} autoPlay muted loop playsInline aria-hidden="true" />;
        }
        if (image) {
          return <img className="nd-skill-tile-preview" src={image} alt="" />;
        }
        return null;
      })()}
      <div className="nd-skill-tile-head">
        <div className="nd-skill-tile-brand">
          <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
            {pluginIconLetter(entry.name)}
          </div>
          <h3 className="nd-skill-tile-title">{entry.name}</h3>
        </div>
        {verdict ? (
          // Known-unsupported: no fake install button. The chip explains why on
          // hover, and clicking it repeats the reason (a dead ✕ explains nothing).
          <button
            type="button"
            className="nd-skill-tile-add unavailable"
            title={reason}
            aria-label={t("workshop.market.unavailable")}
            onClick={(e) => {
              e.stopPropagation();
              onInstall();
            }}
          >
            <Icon name="ban" size={13} />
          </button>
        ) : installable ? (
          <button
            type="button"
            className={`nd-skill-tile-add${canUpdate ? " update" : isInstalled ? " done" : ""}${checking ? " probing" : ""}${installing ? " installing" : ""}`}
            disabled={!installing && (busy || installLocked)}
            title={
              installing
                ? t("workshop.install.expand")
                : canUpdate
                  ? t("workshop.market.update", { version: entry.version })
                  : isInstalled
                    ? t("workshop.market.alreadyInstalled")
                    : t("workshop.market.install")
            }
            aria-label={
              installing
                ? t("workshop.install.expand")
                : canUpdate
                  ? t("workshop.market.update", { version: entry.version })
                  : isInstalled
                    ? t("workshop.market.alreadyInstalled")
                    : t("workshop.market.install")
            }
            onClick={(e) => {
              e.stopPropagation();
              if (installing) onViewProgress();
              else if (!installLocked) onInstall();
            }}
          >
            {installing ? (
              <span className="nd-spin sm" aria-hidden="true" />
            ) : canUpdate ? (
              <Icon name="refresh" size={13} />
            ) : isInstalled ? (
              <Icon name="check" size={13} />
            ) : (
              <Icon name="plus" size={13} />
            )}
          </button>
        ) : (
          <button
            type="button"
            className="nd-skill-tile-add ext"
            title={t("workshop.market.openRepo")}
            aria-label={t("workshop.market.openRepo")}
            onClick={(e) => {
              e.stopPropagation();
              onOpenRepo();
            }}
          >
            <Icon name="externalLaunch" size={13} />
          </button>
        )}
      </div>
      <p className="nd-skill-tile-desc">{entry.description}</p>
      <div className="nd-skill-tile-foot">
        {/* When there is no real name the title already is the id — show the
            author instead of repeating the same string twice. */}
        {entry.name === entry.id ? (
          entry.publisher ? <span className="nd-skill-tile-tag muted">@{entry.publisher}</span> : null
        ) : (
          <span className="nd-skill-tile-tag muted">{entry.id}</span>
        )}
        <span className="nd-skill-tile-tag">{t("workshop.version", { version: entry.version })}</span>
        {entry.stars !== undefined && entry.stars > 0 ? (
          <span className="nd-skill-tile-tag muted" title={t("workshop.detail.stars")}>
            ★ {formatStars(entry.stars)}
          </span>
        ) : null}
        {entry.source !== undefined && entry.source !== OFFICIAL_SOURCE_KEY ? (
          <span className="nd-skill-tile-tag muted">{entry.source}</span>
        ) : null}
        {entry.catalog === "bundled" ? <span className="nd-skill-tile-tag">{t("workshop.catalog.bundled")}</span> : null}
        {/* 预检已经知道这类包里有浏览器脚本：装的是界面扩展，不是技能。
            先说清楚，免得装完发现它多了个挂件却不知道从哪冒出来的。 */}
        {probe !== undefined && probe !== "checking" && probe.ok && (probe.web ?? 0) > 0 ? (
          <span className="nd-skill-tile-tag">{t("workshop.market.webExt")}</span>
        ) : null}
        {probe !== undefined && probe !== "checking" && probe.ok && (probe.bridge ?? 0) > 0 ? (
          <span className="nd-skill-tile-tag">
            {t("workshop.market.bridgeTools", { count: probe.bridge ?? 0 })}
          </span>
        ) : null}
        {entry.featured ? <span className="nd-skill-tile-tag featured">{t("workshop.featured")}</span> : null}
      </div>
    </article>
  );
}

function InstalledPlugins({
  cards,
  toggling,
  pendingEnabled,
  onBrowse,
  onToggle,
  onUninstall,
  onOpenStandalone,
  onOpen,
  t,
}: {
  cards: PluginCard[];
  toggling: string | null;
  /** 开关的乐观态：有值时优先于 card.enabled，请求回来即撤销。 */
  pendingEnabled: Record<string, boolean>;
  onBrowse(): void;
  onToggle(card: PluginCard, enabled: boolean): void;
  onUninstall(card: PluginCard): void;
  onOpenStandalone(card: PluginCard, standaloneId?: string): void;
  onOpen(card: PluginCard): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  if (cards.length === 0) {
    return (
      <div className="nd-page-empty nd-connectors-empty">
        <div className="nd-connectors-empty-icon">
          <Icon name="layers" size={28} />
        </div>
        <h2>{t("workshop.installed.emptyTitle")}</h2>
        <p>{t("workshop.installed.empty")}</p>
        <div className="nd-skills-empty-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={onBrowse}>
            {t("workshop.browseMarket")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nd-skills-tile-grid nd-skills-tile-grid-installed">
      {cards.map((card) => (
        <article
          key={card.id}
          className={`nd-skill-tile nd-skill-tile-installed clickable${card.enabled ? "" : " disabled"}`}
          role="button"
          tabIndex={0}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("button, a, input, label")) return;
            onOpen(card);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen(card);
            }
          }}
        >
          <div className="nd-skill-tile-head">
            <div className="nd-skill-tile-brand">
              <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(card.name)}` }}>
                {pluginIconLetter(card.name)}
              </div>
              <h3 className="nd-skill-tile-title">{card.name}</h3>
            </div>
            <div className="nd-skill-tile-ops">
              {(card.standalone ?? []).length > 0 && card.enabled ? (
                <button
                  type="button"
                  className="nd-skill-tile-add"
                  title={t("workshop.standalone.open")}
                  aria-label={t("workshop.standalone.open")}
                  disabled={!(card.standalone ?? []).some((s) => s.executable)}
                  onClick={() => onOpenStandalone(card, card.standalone?.[0]?.id)}
                >
                  <Icon name="plug" size={13} />
                </button>
              ) : null}
              <label className="nd-switch sm" title={t("workshop.toggle")}>
                <input
                  type="checkbox"
                  checked={pendingEnabled[card.id] ?? card.enabled}
                  aria-busy={toggling === card.id}
                  aria-label={t("workshop.toggle")}
                  onChange={(e) => onToggle(card, e.target.checked)}
                />
                <span className="nd-switch-track" />
              </label>
              <button
                type="button"
                className="nd-skill-tile-add danger"
                disabled={toggling === card.id}
                title={t("workshop.uninstall")}
                aria-label={t("workshop.uninstall")}
                onClick={() => onUninstall(card)}
              >
                <Icon name="x" size={13} />
              </button>
            </div>
          </div>
          <p className="nd-skill-tile-desc">{card.description || card.id}</p>
          <div className="nd-skill-tile-foot">
            {card.runtime?.state === "failed" ? (
              <span className="nd-skill-tile-tag warn" title={card.runtime.reason}>
                {t("workshop.runtime.failed")}
              </span>
            ) : null}
            <span className="nd-skill-tile-tag">{t("workshop.version", { version: card.version })}</span>
            {card.skillCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.skills", { count: card.skillCount })}</span>
            ) : null}
            {card.ruleCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.rules", { count: card.ruleCount })}</span>
            ) : null}
            {card.mcpCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.mcp", { count: card.mcpCount })}</span>
            ) : null}
            {(card.bridgeTools?.length ?? 0) > 0 ? (
              <span className="nd-skill-tile-tag" title={(card.bridgeTools ?? []).join(", ")}>
                {t("workshop.contrib.tools", { count: card.bridgeTools?.length ?? 0 })}
              </span>
            ) : null}
            {card.expertCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.experts", { count: card.expertCount })}</span>
            ) : null}
            {card.contextLayerCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.contextLayers", { count: card.contextLayerCount })}</span>
            ) : null}
            {card.introCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.intro")}</span>
            ) : null}
            {(card.standalone ?? []).length > 0 ? (
              <span className="nd-skill-tile-tag">{t("workshop.standalone.tag")}</span>
            ) : null}
          </div>
        </article>
      ))}
    </div>
  );
}
