import { Icon } from "./Icon";
import { useT } from "../i18n";

interface Props {
  skills: string[];
  onRemove?(name: string): void;
  /** Sent-message display: no remove control. */
  readonly?: boolean;
}

export function ComposerSkillChips({ skills, onRemove, readonly = false }: Props) {
  const t = useT();
  if (skills.length === 0) return null;
  return (
    <div className="composer-skill-chips" aria-label={readonly ? t("run.skills.aria") : t("composer.skills.aria")}>
      {skills.map((name) => (
        <span key={name} className="composer-skill-chip">
          <Icon name="skill" size={10} className="composer-skill-chip-icon" />
          <span className="composer-skill-chip-text">{name}</span>
          {!readonly && onRemove ? (
            <button type="button" className="composer-skill-chip-remove" aria-label={t("composer.skills.remove", { name })} onClick={() => onRemove(name)}>
              <Icon name="x" size={10} />
            </button>
          ) : null}
        </span>
      ))}
    </div>
  );
}
