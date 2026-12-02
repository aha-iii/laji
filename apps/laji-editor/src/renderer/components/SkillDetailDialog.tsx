// Skill pack detail sheet — install / uninstall per scope.

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillMarketEntry, SkillScope } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

interface InstallState {
  global: boolean;
  workspace: boolean;
}

interface Props {
  entry: SkillMarketEntry;
  installState: InstallState;
  workspacePath: string | null;
  busy: boolean;
  onClose(): void;
  onGet(): void;
  onUninstall(scope: SkillScope): void;
}

function displayTitle(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function skillIconLetter(name: string): string {
  const parts = name.split("-").filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

export function SkillDetailDialog({
  entry,
  installState,
  workspacePath,
  busy,
  onClose,
  onGet,
  onUninstall,
}: Props) {
  const t = useT();
  const installedAny = installState.global || installState.workspace;
  const catalogKey: MessageKey = entry.catalog === "bundled" ? "skills.catalog.bundled" : "skills.catalog.remote";

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-detail-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-skill-detail-head">
          <button type="button" className="nd-skill-detail-back" disabled={busy} onClick={onClose}>
            <Icon name="chevron" size={14} />
            {t("skills.detail.back")}
          </button>
          <div className="nd-skill-detail-actions">
            {installedAny ? (
              <>
                {installState.global ? (
                  <button type="button" className="nd-skill-detail-link danger" disabled={busy} onClick={() => onUninstall("global")}>
                    {t("skills.detail.uninstallGlobal")}
                  </button>
                ) : null}
                {installState.workspace ? (
                  <button type="button" className="nd-skill-detail-link danger" disabled={busy} onClick={() => onUninstall("workspace")}>
                    {t("skills.detail.uninstallWorkspace")}
                  </button>
                ) : null}
              </>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onGet}>
                {t("skills.market.get")}
              </button>
            )}
          </div>
        </header>

        <div className="nd-skill-detail-hero">
          <div className="nd-skill-tile-icon xl" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
            {skillIconLetter(entry.name)}
          </div>
          <div>
            <h1>{displayTitle(entry.name)}</h1>
            <p className="nd-skill-detail-sub">
              {[entry.publisher, t(catalogKey)].filter(Boolean).join(" · ")}
              {entry.version ? ` · ${t("skills.version", { version: entry.version })}` : ""}
            </p>
          </div>
        </div>

        <p className="nd-skill-detail-desc">{entry.description}</p>

        <section className="nd-skill-detail-section">
          <h3>{t("skills.detail.availability")}</h3>
          <div className="nd-skill-detail-scope-list">
            <ScopeRow
              label={t("skills.scope.global")}
              installed={installState.global}
              installedLabel={t("skills.market.alreadyInstalled")}
              notInstalledLabel={t("skills.detail.notInstalled")}
            />
            <ScopeRow
              label={workspacePath ? t("skills.install.forProject", { name: workspacePath.split(/[/\\]/).pop() ?? "" }) : t("skills.scope.workspace")}
              installed={installState.workspace}
              installedLabel={t("skills.market.alreadyInstalled")}
              notInstalledLabel={workspacePath ? t("skills.detail.notInstalled") : t("skills.install.noWorkspace")}
            />
          </div>
        </section>

        {entry.homepage ? (
          <footer className="nd-skill-detail-foot">
            <button
              type="button"
              className="nd-skills-hub-link"
              disabled={busy}
              onClick={() => {
                void invoke("shell:openExternal", { url: entry.homepage });
              }}
            >
              {t("skills.openHome")}
              <span className="nd-skills-ext" aria-hidden>
                ↗
              </span>
            </button>
          </footer>
        ) : null}
      </div>
    </div>
  );
}

function ScopeRow({
  label,
  installed,
  installedLabel,
  notInstalledLabel,
}: {
  label: string;
  installed: boolean;
  installedLabel: string;
  notInstalledLabel: string;
}) {
  return (
    <div className={`nd-skill-detail-scope ${installed ? "installed" : ""}`}>
      <span>{label}</span>
      <span className="nd-skill-detail-scope-status">{installed ? installedLabel : notInstalledLabel}</span>
    </div>
  );
}
