import { useT } from "../i18n";
import { Icon } from "./Icon";
import type { ComposerConnectorOption, ComposerConnectorStatus, ComposerSkillOption } from "@laji/client-core/shared/model";

interface Props {
  connectors: ComposerConnectorOption[];
  selected: readonly string[];
  disabled?: boolean;
  query: string;
  onQueryChange(query: string): void;
  onToggle(name: string, enabled: boolean): void;
  onOpenDetail?(name: string): void;
  onOpenSettings?(): void;
}

function connectorHue(name: string): number {
  let h = 17;
  for (let i = 0; i < name.length; i++) h = (h * 37 + name.charCodeAt(i)) % 360;
  return h;
}

function connectorIconLetter(name: string): string {
  const parts = name.split(/[-_]/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

function statusLabelKey(status: ComposerConnectorStatus): "composer.connectors.status.online" | "composer.connectors.status.error" | "composer.connectors.status.pending" {
  if (status === "error") return "composer.connectors.status.error";
  if (status === "online") return "composer.connectors.status.online";
  return "composer.connectors.status.pending";
}

export function ComposerConnectorsFlyout({
  connectors,
  selected,
  disabled,
  query,
  onQueryChange,
  onToggle,
  onOpenDetail,
  onOpenSettings,
}: Props) {
  const t = useT();
  const q = query.trim().toLowerCase();
  const filtered = q === "" ? connectors : connectors.filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q));

  const user = filtered.filter((c) => (c.scope ?? "user") === "user");
  const project = filtered.filter((c) => c.scope === "project");

  const renderSection = (titleKey: "composer.add.connectorsUser" | "composer.add.connectorsProject", items: ComposerConnectorOption[]) => {
    if (items.length === 0) return null;
    return (
      <>
        <div className="composer-connector-section-label">{t(titleKey)}</div>
        {items.map((c) => {
          const on = selected.includes(c.name);
          return (
            <div key={c.name} className={`composer-connector-row${on ? " selected" : ""}`}>
              <span className="composer-connector-row-icon" style={{ ["--skill-h" as string]: `${connectorHue(c.name)}` }}>
                {connectorIconLetter(c.name)}
              </span>
              <div className="composer-connector-row-body">
                {onOpenDetail ? (
                  <button
                    type="button"
                    className="composer-connector-row-name composer-connector-row-name-btn"
                    title={c.name}
                    aria-label={t("composer.connectors.openDetail", { name: c.name })}
                    onClick={() => onOpenDetail(c.name)}
                  >
                    {c.name}
                  </button>
                ) : (
                  <span className="composer-connector-row-name" title={c.name}>
                    {c.name}
                  </span>
                )}
                <span className={`composer-connector-row-status is-${c.status}`}>
                  <span className="composer-connector-status-dot" aria-hidden />
                  {t(statusLabelKey(c.status))}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className={`composer-connector-toggle${on ? " on" : ""}`}
                aria-checked={on}
                aria-label={t("composer.connectors.toggle", { name: c.name })}
                disabled={disabled}
                onClick={() => onToggle(c.name, !on)}
              />
            </div>
          );
        })}
      </>
    );
  };

  return (
    <div className="composer-add-flyout composer-connectors-flyout" role="menu">
      <div className="composer-add-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          value={query}
          placeholder={t("composer.add.searchConnectors")}
          onChange={(e) => onQueryChange(e.target.value)}
          autoFocus
        />
      </div>
      <div className="composer-connector-list">
        {filtered.length === 0 ? (
          <p className="composer-add-empty">{t("composer.add.connectorsEmpty")}</p>
        ) : (
          <>
            {renderSection("composer.add.connectorsUser", user)}
            {renderSection("composer.add.connectorsProject", project)}
          </>
        )}
      </div>
      {onOpenSettings ? (
        <>
          <div className="composer-add-divider" />
          <button type="button" className="composer-add-item composer-connector-settings" disabled={disabled} onClick={onOpenSettings}>
            <Icon name="settings" size={14} />
            {t("composer.add.openConnectorSettings")}
          </button>
        </>
      ) : null}
    </div>
  );
}
