import { useT } from "../i18n";
import { Icon } from "./Icon";
import type { ComposerSkillOption } from "@laji/client-core/shared/model";

interface Props {
  skills: ComposerSkillOption[];
  selected: readonly string[];
  disabled?: boolean;
  query: string;
  onQueryChange(query: string): void;
  onToggle(name: string, enabled: boolean): void;
  onOpenDetail?(name: string): void;
  onUploadSkill?(): void;
  onManageSkills?(): void;
}

function skillHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function skillIconLetter(name: string): string {
  const parts = name.split("-").filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

export function ComposerSkillsFlyout({
  skills,
  selected,
  disabled,
  query,
  onQueryChange,
  onToggle,
  onOpenDetail,
  onUploadSkill,
  onManageSkills,
}: Props) {
  const t = useT();
  const q = query.trim().toLowerCase();
  const filtered = q === "" ? skills : skills.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));

  return (
    <div className="composer-add-flyout composer-connectors-flyout composer-skills-flyout" role="menu">
      <div className="composer-add-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          value={query}
          placeholder={t("composer.add.searchSkills")}
          onChange={(e) => onQueryChange(e.target.value)}
          autoFocus
        />
      </div>
      <div className="composer-connector-list">
        {filtered.length === 0 ? (
          <p className="composer-add-empty">{t("composer.add.skillsEmpty")}</p>
        ) : (
          filtered.map((s) => {
            const on = selected.includes(s.name);
            return (
              <div key={s.name} className={`composer-connector-row${on ? " selected" : ""}`}>
                <span className="composer-connector-row-icon" style={{ ["--skill-h" as string]: `${skillHue(s.name)}` }}>
                  {skillIconLetter(s.name)}
                </span>
                <div className="composer-connector-row-body">
                  {onOpenDetail ? (
                    <button
                      type="button"
                      className="composer-connector-row-name composer-connector-row-name-btn"
                      title={s.name}
                      aria-label={t("composer.skills.openDetail", { name: s.name })}
                      onClick={() => onOpenDetail(s.name)}
                    >
                      {s.name}
                    </button>
                  ) : (
                    <span className="composer-connector-row-name" title={s.name}>
                      {s.name}
                    </span>
                  )}
                  {s.description ? (
                    <span className="composer-connector-row-desc" title={s.description}>
                      {s.description}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  role="switch"
                  className={`composer-connector-toggle${on ? " on" : ""}`}
                  aria-checked={on}
                  aria-label={t("composer.skills.toggle", { name: s.name })}
                  disabled={disabled}
                  onClick={() => onToggle(s.name, !on)}
                />
              </div>
            );
          })
        )}
      </div>
      {(onUploadSkill || onManageSkills) && (
        <>
          <div className="composer-add-divider" />
          {onUploadSkill ? (
            <button type="button" className="composer-add-item" disabled={disabled} onClick={onUploadSkill}>
              <Icon name="attach" size={14} />
              {t("composer.add.uploadSkill")}
            </button>
          ) : null}
          {onManageSkills ? (
            <button type="button" className="composer-add-item composer-connector-settings" disabled={disabled} onClick={onManageSkills}>
              <Icon name="settings" size={14} />
              {t("composer.add.manageSkills")}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}
