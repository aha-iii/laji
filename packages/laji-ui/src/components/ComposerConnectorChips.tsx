import { Icon } from "./Icon";
import { useT } from "../i18n";

interface Props {
  connectors: string[];
  onRemove(name: string): void;
}

export function ComposerConnectorChips({ connectors, onRemove }: Props) {
  const t = useT();
  if (connectors.length === 0) return null;
  return (
    <div className="composer-connector-chips" aria-label={t("composer.connectors.aria")}>
      {connectors.map((name) => (
        <span key={name} className="composer-connector-chip">
          <Icon name="plug" size={10} />
          <span className="composer-connector-chip-text">{name}</span>
          <button
            type="button"
            className="composer-connector-chip-remove"
            aria-label={t("composer.connectors.remove", { name })}
            onClick={() => onRemove(name)}
          >
            <Icon name="x" size={10} />
          </button>
        </span>
      ))}
    </div>
  );
}
