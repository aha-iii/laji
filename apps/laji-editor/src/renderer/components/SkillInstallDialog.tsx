// Install scope picker — segment choice "all workspaces / pick…", one action button.

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillMarketEntry } from "../../shared/desktop-messages";
import { useT } from "../i18n";

interface Props {
  entry: SkillMarketEntry;
  workspaces: ReadonlyArray<{ path: string; name: string }>;
  busy: boolean;
  onClose(): void;
  /** `null` = all workspaces; otherwise the explicitly picked paths (never empty). */
  onInstall(workspaces: string[] | null): void;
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

export function SkillInstallDialog({ entry, workspaces, busy, onClose, onInstall }: Props) {
  const t = useT();
  const [pick, setPick] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());

  const canInstall = !pick || checked.size > 0;
  const install = () => {
    onInstall(pick ? [...checked] : null);
  };

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-install-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-skill-install-head">
          <div className="nd-skill-install-identity">
            <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
              {skillIconLetter(entry.name)}
            </div>
            <div>
              <h2>{t("skills.install.title", { name: displayTitle(entry.name) })}</h2>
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

        <div className="nd-skill-install-seg" role="radiogroup" aria-label={t("skills.install.scopeTitle")}>
          <button type="button" className={pick ? "" : "on"} disabled={busy} onClick={() => setPick(false)}>
            {t("skills.install.allWs")}
          </button>
          <button type="button" className={pick ? "on" : ""} disabled={busy} onClick={() => setPick(true)}>
            {t("skills.install.pickWs")}
          </button>
        </div>

        {pick ? (
          <div className="nd-skill-install-options" role="group" aria-label={t("skills.install.pickWs")}>
            {workspaces.map((w) => (
              <label key={w.path} className="nd-skill-install-option">
                <input
                  type="checkbox"
                  checked={checked.has(w.path)}
                  disabled={busy}
                  onChange={() =>
                    setChecked((prev) => {
                      const next = new Set(prev);
                      if (next.has(w.path)) next.delete(w.path);
                      else next.add(w.path);
                      return next;
                    })
                  }
                />
                <span className="nd-skill-install-option-body">
                  <span className="nd-skill-install-option-title">{w.name}</span>
                  <span className="nd-skill-install-option-sub" title={w.path}>{w.path}</span>
                </span>
              </label>
            ))}
          </div>
        ) : null}

        <footer className="nd-mcp-dialog-foot" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !canInstall} onClick={install}>
            {busy ? t("skills.install.installing") : t("skills.install.confirm")}
          </button>
        </footer>
      </div>
    </div>
  );
}
