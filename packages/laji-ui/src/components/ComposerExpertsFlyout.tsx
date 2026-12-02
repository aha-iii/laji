import { useState } from "react";

import type { ComposerExpertOption } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import { expertAvatarHue } from "../subagent-expert-mark";
import { ExpertMarkGlyph } from "./ExpertMarkGlyph";
import { Icon } from "./Icon";

export interface ComposerExpertMarketOption {
  id: string;
  name: string;
  description: string;
}

interface Props {
  experts: ComposerExpertOption[];
  /** Bundled market entries not yet installed (optional). */
  market?: readonly ComposerExpertMarketOption[];
  /** Enabled expert ids (`experts:list.enabledIds`). */
  selected: readonly string[];
  disabled?: boolean;
  query: string;
  onQueryChange(query: string): void;
  onToggle(id: string, enabled: boolean): void;
  onInstall?(id: string): void;
  onOpenDetail?(id: string): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
}

export function ComposerExpertsFlyout({
  experts,
  market = [],
  selected,
  disabled,
  query,
  onQueryChange,
  onToggle,
  onInstall,
  onOpenDetail,
  onUploadExpert,
  onManageExperts,
}: Props) {
  const t = useT();
  const q = query.trim().toLowerCase();
  const match = (name: string, description: string) =>
    q === "" || name.toLowerCase().includes(q) || description.toLowerCase().includes(q);
  const filtered = experts.filter((e) => match(e.name, e.description));
  const filteredMarket = market.filter((e) => match(e.name, e.description));

  /** 专家 / 专家团 split — tab bar only renders when teams exist. */
  const [tab, setTab] = useState<"experts" | "teams">(() =>
    experts.some((e) => e.kind !== "team") || market.length > 0 ? "experts" : "teams",
  );
  const hasTeams = experts.some((e) => e.kind === "team");
  const soloEntries = filtered.filter((e) => e.kind !== "team");
  const teamEntries = filtered.filter((e) => e.kind === "team");
  const activeRows = tab === "teams" ? teamEntries : soloEntries;

  const renderRow = (e: ComposerExpertOption) => {
    const on = selected.includes(e.id);
    return (
      <div key={e.id} className={`composer-connector-row${on ? " selected" : ""}`}>
        <span
          className="composer-connector-row-icon composer-expert-row-icon"
          style={{ ["--expert-h" as string]: String(expertAvatarHue(e.id)) }}
        >
          <ExpertMarkGlyph id={e.id} />
        </span>
        <div className="composer-connector-row-body">
          {onOpenDetail ? (
            <button
              type="button"
              className="composer-connector-row-name composer-connector-row-name-btn"
              title={e.name}
              aria-label={t("composer.experts.openDetail", { name: e.name })}
              onClick={() => onOpenDetail(e.id)}
            >
              {e.name}
            </button>
          ) : (
            <span className="composer-connector-row-name" title={e.name}>
              {e.name}
            </span>
          )}
          {e.description ? (
            <span className="composer-connector-row-desc" title={e.description}>
              {e.description}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          className={`composer-connector-toggle${on ? " on" : ""}`}
          aria-checked={on}
          aria-label={t("composer.experts.toggle", { name: e.name })}
          disabled={disabled}
          onClick={() => onToggle(e.id, !on)}
        />
      </div>
    );
  };

  return (
    <div className="composer-add-flyout composer-connectors-flyout composer-experts-flyout" role="menu">
      <div className="composer-add-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          value={query}
          placeholder={t("composer.add.searchExperts")}
          onChange={(e) => onQueryChange(e.target.value)}
          autoFocus
        />
      </div>
      {hasTeams ? (
        <div className="composer-experts-tabs" role="tablist" aria-label={t("composer.experts.tabsAria")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "experts"}
            className={`composer-experts-tab${tab === "experts" ? " active" : ""}`}
            onClick={() => setTab("experts")}
          >
            {t("composer.experts.tabExperts")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "teams"}
            className={`composer-experts-tab${tab === "teams" ? " active" : ""}`}
            onClick={() => setTab("teams")}
          >
            {t("composer.experts.tabTeams")}
          </button>
        </div>
      ) : null}
      <div className="composer-connector-list">
        {activeRows.length === 0 && (tab === "experts" ? filteredMarket.length === 0 : true) ? (
          <p className="composer-add-empty">
            {tab === "teams" ? t("composer.add.teamsEmpty") : t("composer.add.expertsEmpty")}
          </p>
        ) : (
          <>
            {activeRows.map(renderRow)}
            {tab === "experts"
              ? filteredMarket.map((e) => (
                  <div key={`mkt-${e.id}`} className="composer-connector-row composer-expert-row-market">
                    <span
                      className="composer-connector-row-icon composer-expert-row-icon composer-expert-row-icon--muted"
                      style={{ ["--expert-h" as string]: String(expertAvatarHue(e.id)) }}
                    >
                      <ExpertMarkGlyph id={e.id} />
                    </span>
                    <div className="composer-connector-row-body">
                      <span className="composer-connector-row-name" title={e.name}>
                        {e.name}
                      </span>
                      {e.description ? (
                        <span className="composer-connector-row-desc" title={e.description}>
                          {e.description}
                        </span>
                      ) : null}
                    </div>
                    {onInstall ? (
                      <button
                        type="button"
                        className="composer-expert-install-btn"
                        disabled={disabled}
                        onClick={() => onInstall(e.id)}
                      >
                        {t("composer.experts.install")}
                      </button>
                    ) : null}
                  </div>
                ))
              : null}
          </>
        )}
      </div>
      {(onUploadExpert || onManageExperts) && (
        <>
          <div className="composer-add-divider" />
          {onUploadExpert ? (
            <button type="button" className="composer-add-item" disabled={disabled} onClick={onUploadExpert}>
              <Icon name="attach" size={14} />
              {t("composer.add.uploadExpert")}
            </button>
          ) : null}
          {onManageExperts ? (
            <button type="button" className="composer-add-item composer-connector-settings" disabled={disabled} onClick={onManageExperts}>
              <Icon name="settings" size={14} />
              {t("composer.add.manageExperts")}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}
