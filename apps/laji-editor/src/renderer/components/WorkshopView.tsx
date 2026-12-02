// Plugin workshop (创意工坊): browse bundled/remote catalog, install, enable, uninstall.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type {
  PluginCard,
  PluginListView,
  PluginMarketEntry,
  PluginMarketView,
} from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { CapabilityHubTabs } from "./CapabilityHubTabs";

interface Props {
  onNotify(level: "info" | "error", message: string): void;
  onNavigate(route: "workshop" | "skills" | "connectors"): void;
}

type View = "market" | "installed";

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

function catalogStatusKey(view: PluginMarketView): MessageKey | null {
  if (view.remote.ok) return "workshop.hub.synced";
  if (view.remote.fromCache) return "workshop.hub.cached";
  if (view.remote.error) return "workshop.hub.offline";
  return null;
}

export function WorkshopView({ onNotify, onNavigate }: Props) {
  const t = useT();
  const [view, setView] = useState<View>("market");
  const [installed, setInstalled] = useState<PluginListView | null>(null);
  const [market, setMarket] = useState<PluginMarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);

  const refresh = useCallback((force = false) => {
    setError(null);
    Promise.all([invoke("plugins:list", {}), invoke("plugins:market", { refresh: force })]).then(
      ([list, mkt]) => {
        setInstalled(list);
        setMarket(mkt);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const installedById = useMemo(() => {
    const map = new Map<string, PluginCard>();
    for (const p of installed?.plugins ?? []) map.set(p.id, p);
    return map;
  }, [installed]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (market?.plugins ?? [])
      .filter((p) => {
        if (q === "") return true;
        return (
          p.id.toLowerCase().includes(q) ||
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          (p.publisher?.toLowerCase() ?? "").includes(q)
        );
      })
      .sort((a, b) => {
        if (a.featured !== b.featured) return a.featured ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [market, query]);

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

  const install = (id: string) => {
    void runAction(async () => {
      const res = await invoke("plugins:install", { id });
      onNotify("info", t("workshop.installed", { name: id }));
      if (res.needsRestart) onNotify("info", t("workshop.restartHint"));
      setView("installed");
    });
  };

  const toggleEnabled = (card: PluginCard, enabled: boolean) => {
    setToggling(card.id);
    void (async () => {
      try {
        const res = enabled
          ? await invoke("plugins:enable", { id: card.id })
          : await invoke("plugins:disable", { id: card.id });
        if (res.needsRestart) onNotify("info", t("workshop.restartHint"));
        refresh();
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
        refresh();
      } finally {
        setToggling((cur) => (cur === card.id ? null : cur));
      }
    })();
  };

  const uninstall = (card: PluginCard) => {
    if (!window.confirm(t("workshop.uninstall.confirm", { name: card.name }))) return;
    void runAction(async () => {
      const res = await invoke("plugins:uninstall", { id: card.id });
      onNotify("info", t("workshop.uninstalled", { name: card.name }));
      if (res.needsRestart) onNotify("info", t("workshop.restartHint"));
    });
  };

  const sideload = async () => {
    try {
      const picked = await invoke("plugins:pickInstall", {});
      if (!picked) return;
      setBusy(true);
      const res = await invoke("plugins:installPath", { sourcePath: picked });
      onNotify("info", t("workshop.installed", { name: res.id }));
      if (res.needsRestart) onNotify("info", t("workshop.restartHint"));
      refresh();
      setView("installed");
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const installedCount = installed?.plugins.length ?? 0;
  const statusKey = market ? catalogStatusKey(market) : null;
  const statusWhen = market?.remote.fetchedAt
    ? new Date(market.remote.fetchedAt).toLocaleString()
    : t("workshop.hub.unknownWhen");

  return (
    <div className="nd-page nd-skills-hub nd-workshop-hub">
      <CapabilityHubTabs
        active="workshop"
        onSelect={(tab) => {
          if (tab === "skills") onNavigate("skills");
          if (tab === "connectors") onNavigate("connectors");
        }}
      />

      <header className="nd-workshop-head">
        <h1 className="nd-workshop-title">{t("workshop.title")}</h1>
        <p className="nd-workshop-sub">{t("workshop.subtitle")}</p>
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
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            title={t("workshop.sideload")}
            onClick={() => void sideload()}
          >
            <Icon name="attach" size={12} />
            {t("workshop.sideload")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("workshop.refresh")} onClick={() => refresh(true)}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </div>

      {statusKey && view === "market" && market ? (
        <div
          className={`nd-skills-catalog-note nd-skills-hub-status ${market.remote.ok ? "ok" : market.remote.fromCache ? "cache" : "error"}`}
        >
          {t(statusKey, {
            count: market.plugins.length,
            when: statusWhen,
            detail: market.remote.error ?? t("workshop.hub.unknownError"),
          })}
          {market.catalog === "mixed" ? <span className="nd-skills-hub-status-tag">{t("workshop.hub.mixed")}</span> : null}
        </div>
      ) : null}

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : installed === null || market === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : view === "installed" ? (
        <InstalledPlugins
          cards={filteredInstalled}
          busy={busy}
          toggling={toggling}
          onBrowse={() => setView("market")}
          onToggle={toggleEnabled}
          onUninstall={uninstall}
          t={t}
        />
      ) : filteredMarket.length === 0 ? (
        <div className="nd-page-empty nd-skills-market-empty">
          <p>{(market?.plugins.length ?? 0) === 0 ? t("workshop.market.empty") : t("workshop.noMatch")}</p>
        </div>
      ) : (
        <div className="nd-skills-tile-grid">
          {filteredMarket.map((entry) => (
            <MarketPluginTile
              key={entry.id}
              entry={entry}
              installed={installedById.get(entry.id)}
              busy={busy}
              onInstall={() => install(entry.id)}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function MarketPluginTile({
  entry,
  installed,
  busy,
  onInstall,
  t,
}: {
  entry: PluginMarketEntry;
  installed?: PluginCard;
  busy: boolean;
  onInstall(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const isInstalled = Boolean(installed);

  return (
    <article className="nd-skill-tile nd-skill-tile-market">
      <div className="nd-skill-tile-head">
        <div className="nd-skill-tile-brand">
          <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
            {pluginIconLetter(entry.name)}
          </div>
          <h3 className="nd-skill-tile-title">{entry.name}</h3>
        </div>
        <button
          type="button"
          className={`nd-skill-tile-add${isInstalled ? " done" : ""}`}
          disabled={busy || isInstalled}
          title={isInstalled ? t("workshop.market.alreadyInstalled") : t("workshop.market.install")}
          aria-label={isInstalled ? t("workshop.market.alreadyInstalled") : t("workshop.market.install")}
          onClick={() => {
            if (!isInstalled) onInstall();
          }}
        >
          {isInstalled ? <Icon name="check" size={13} /> : <Icon name="plus" size={13} />}
        </button>
      </div>
      <p className="nd-skill-tile-desc">{entry.description}</p>
      <div className="nd-skill-tile-foot">
        <span className="nd-skill-tile-tag muted">{entry.id}</span>
        <span className="nd-skill-tile-tag">{t("workshop.version", { version: entry.version })}</span>
        {entry.catalog === "bundled" ? <span className="nd-skill-tile-tag">{t("workshop.catalog.bundled")}</span> : null}
        {entry.featured ? <span className="nd-skill-tile-tag featured">{t("workshop.featured")}</span> : null}
      </div>
    </article>
  );
}

function InstalledPlugins({
  cards,
  busy,
  toggling,
  onBrowse,
  onToggle,
  onUninstall,
  t,
}: {
  cards: PluginCard[];
  busy: boolean;
  toggling: string | null;
  onBrowse(): void;
  onToggle(card: PluginCard, enabled: boolean): void;
  onUninstall(card: PluginCard): void;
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
        <article key={card.id} className={`nd-skill-tile nd-skill-tile-installed${card.enabled ? "" : " disabled"}`}>
          <div className="nd-skill-tile-head">
            <div className="nd-skill-tile-brand">
              <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(card.name)}` }}>
                {pluginIconLetter(card.name)}
              </div>
              <h3 className="nd-skill-tile-title">{card.name}</h3>
            </div>
            <div className="nd-skill-tile-ops">
              <label className={`nd-switch sm ${toggling === card.id ? "pending" : ""}`} title={t("workshop.toggle")}>
                <input
                  type="checkbox"
                  checked={card.enabled}
                  disabled={toggling === card.id || busy}
                  aria-label={t("workshop.toggle")}
                  onChange={(e) => onToggle(card, e.target.checked)}
                />
                <span className="nd-switch-track" />
              </label>
              <button
                type="button"
                className="nd-skill-tile-add danger"
                disabled={busy}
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
            {card.workbenchCount > 0 ? (
              <span className="nd-skill-tile-tag muted" title={t("workshop.contrib.pendingHint")}>
                {t("workshop.contrib.workbenchPending", { count: card.workbenchCount })}
              </span>
            ) : null}
            {card.expertCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.experts", { count: card.expertCount })}</span>
            ) : null}
            {card.contextLayerCount > 0 ? (
              <span className="nd-skill-tile-tag muted">{t("workshop.contrib.contextLayers", { count: card.contextLayerCount })}</span>
            ) : null}
          </div>
        </article>
      ))}
    </div>
  );
}
