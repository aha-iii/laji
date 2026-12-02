// Experts hub: select active persona from plugin-installed expert packs.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { ExpertCard, ExpertListView } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { CapabilityHubTabs } from "./CapabilityHubTabs";

interface Props {
  onNotify(level: "info" | "error", message: string): void;
  onNavigate(route: "experts" | "skills" | "connectors"): void;
}

export function ExpertsView({ onNotify, onNavigate }: Props) {
  const t = useT();
  const [view, setView] = useState<ExpertListView | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    invoke("experts:list", {}).then(setView, (e: unknown) =>
      onNotify("error", e instanceof Error ? e.message : String(e)),
    );
  }, [onNotify]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (view?.experts ?? []).filter((e) => {
      if (q === "") return true;
      return e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || e.description.toLowerCase().includes(q);
    });
  }, [view, query]);

  const setActive = (card: ExpertCard | null) => {
    setBusy(true);
    void invoke("experts:setActive", { id: card?.id ?? null })
      .then((next) => {
        setView(next);
        onNotify("info", card ? t("experts.activated", { name: card.name }) : t("experts.cleared"));
      })
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="nd-page nd-skills-hub">
      <CapabilityHubTabs
        active="experts"
        onSelect={(tab) => {
          if (tab === "skills") onNavigate("skills");
          if (tab === "connectors") onNavigate("connectors");
        }}
      />

      <header className="nd-workshop-head">
        <h1 className="nd-workshop-title">{t("experts.title")}</h1>
        <p className="nd-workshop-sub">{t("experts.subtitle")}</p>
      </header>

      <div className="nd-skills-hub-top">
        <div className="nd-cap-hub-search nd-skills-hub-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder={t("experts.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("experts.search")}
          />
        </div>
        <div className="nd-skills-hub-top-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("experts.refresh")} onClick={refresh}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </div>

      {view === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : filtered.length === 0 ? (
        <div className="nd-page-empty nd-connectors-empty">
          <div className="nd-connectors-empty-icon">
            <Icon name="users" size={28} />
          </div>
          <h2>{t("experts.emptyTitle")}</h2>
          <p>{t("experts.empty")}</p>
        </div>
      ) : (
        <div className="nd-skills-tile-grid nd-skills-tile-grid-installed">
          <article className={`nd-skill-tile nd-skill-tile-installed${view.activeId === null ? " active" : ""}`}>
            <div className="nd-skill-tile-head">
              <div className="nd-skill-tile-brand">
                <h3 className="nd-skill-tile-title">{t("experts.none")}</h3>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || view.activeId === null} onClick={() => setActive(null)}>
                {t("experts.use")}
              </button>
            </div>
            <p className="nd-skill-tile-desc">{t("experts.noneHint")}</p>
          </article>
          {filtered.map((card) => (
            <article key={card.id} className={`nd-skill-tile nd-skill-tile-installed${card.active ? " active" : ""}`}>
              <div className="nd-skill-tile-head">
                <div className="nd-skill-tile-brand">
                  <h3 className="nd-skill-tile-title">{card.name}</h3>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${card.active ? "btn-primary" : "btn-secondary"}`}
                  disabled={busy || card.active}
                  onClick={() => setActive(card)}
                >
                  {card.active ? t("experts.active") : t("experts.use")}
                </button>
              </div>
              <p className="nd-skill-tile-desc">{card.description || card.id}</p>
              <div className="nd-skill-tile-foot">
                <span className="nd-skill-tile-tag muted">{card.id}</span>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
