// Install scope picker — Cursor-style "Add for Myself / Add to Project".

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillMarketEntry, SkillScope } from "../../shared/desktop-messages";
import { useT } from "../i18n";

interface Props {
  entry: SkillMarketEntry;
  workspacePath: string | null;
  installedGlobal: boolean;
  installedWorkspace: boolean;
  busy: boolean;
  onClose(): void;
  onInstall(scope: SkillScope): void;
}

function projectName(workspacePath: string): string {
  const parts = workspacePath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? workspacePath;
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

export function SkillInstallDialog({
  entry,
  workspacePath,
  installedGlobal,
  installedWorkspace,
  busy,
  onClose,
  onInstall,
}: Props) {
  const t = useT();
  const defaultScope: SkillScope =
    !installedGlobal ? "global" : workspacePath && !installedWorkspace ? "workspace" : "global";
  const [scope, setScope] = useState<SkillScope>(defaultScope);

  const canGlobal = !installedGlobal;
  const canWorkspace = Boolean(workspacePath) && !installedWorkspace;
  const canInstall = (scope === "global" && canGlobal) || (scope === "workspace" && canWorkspace);

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-install-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-skill-install-head">
          <div className="nd-skill-install-identity">
            <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
              {skillIconLetter(entry.name)}
            </div>
            <div>
              <h2>{displayTitle(entry.name)}</h2>
              <p className="nd-skill-install-meta">
                {entry.catalog === "remote" ? t("skills.catalog.remote") : t("skills.catalog.bundled")}
                {entry.version ? ` · ${t("skills.version", { version: entry.version })}` : ""}
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("skills.editor.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <p className="nd-skill-install-desc">{entry.description}</p>

        <div className="nd-skill-install-options" role="radiogroup" aria-label={t("skills.install.scopeTitle")}>
          <label className={`nd-skill-install-option ${scope === "global" ? "selected" : ""} ${!canGlobal ? "disabled" : ""}`}>
            <input
              type="radio"
              name="skill-install-scope"
              value="global"
              checked={scope === "global"}
              disabled={!canGlobal || busy}
              onChange={() => setScope("global")}
            />
            <span className="nd-skill-install-option-body">
              <span className="nd-skill-install-option-title">{t("skills.install.forMyself")}</span>
              <span className="nd-skill-install-option-sub">{t("skills.install.forMyselfHint")}</span>
            </span>
            {installedGlobal ? <span className="nd-skill-install-badge">{t("skills.market.alreadyInstalled")}</span> : null}
          </label>

          <label
            className={`nd-skill-install-option ${scope === "workspace" ? "selected" : ""} ${!canWorkspace ? "disabled" : ""}`}
          >
            <input
              type="radio"
              name="skill-install-scope"
              value="workspace"
              checked={scope === "workspace"}
              disabled={!canWorkspace || busy}
              onChange={() => setScope("workspace")}
            />
            <span className="nd-skill-install-option-body">
              <span className="nd-skill-install-option-title">
                {workspacePath ? t("skills.install.forProject", { name: projectName(workspacePath) }) : t("skills.install.forProjectEmpty")}
              </span>
              <span className="nd-skill-install-option-sub">
                {workspacePath ? workspacePath : t("skills.install.noWorkspace")}
              </span>
            </span>
            {installedWorkspace ? <span className="nd-skill-install-badge">{t("skills.market.alreadyInstalled")}</span> : null}
          </label>
        </div>

        <footer className="nd-mcp-dialog-foot">
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onClose}>
            {t("skills.editor.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy || !canInstall}
            onClick={() => onInstall(scope)}
          >
            {busy ? t("skills.install.installing") : t("skills.market.get")}
          </button>
        </footer>
      </div>
    </div>
  );
}
