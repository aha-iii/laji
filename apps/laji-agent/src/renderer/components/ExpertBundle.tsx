// Bundled-payload blocks shared by the expert and team detail sheets.
//
// Two sections, deliberately split: 「随包技能」 (installs scoped to this expert — the files
// live in the skills catalog so the engine can resolve them, but the hub list hides them)
// and 「随包脚本」 (lands in expert-bin/<id>/). Each renders a two-column card grid; every card
// opens an in-place dialog that reuses the skills-hub detail sheet skeleton (`.nd-skill-
// detail-dialog` + `.nd-skill-detail-body`) so reading a bundled skill looks exactly like
// reading a hub skill — that parity is the point, not a coincidence.
//
// Descriptions follow the locale: SKILL.md may ship `description_i18n` and the pack metadata
// may ship `binNote_i18n`; the base text is the fallback when no variant matches.

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { Markdown } from "@nerve-ext/webview/components/Markdown";

import { invoke } from "../bridge";
import { useT } from "../i18n";
import { useExpertL10n } from "./ExpertAvatar";
/** Same title-casing the skills hub uses, so the same skill reads the same in both sheets. */
function displayTitle(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

/** Deterministic hue per name — mirrors the skills-hub tile colours. */
function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function iconLetters(name: string): string {
  const parts = name.split("-").filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

/** One bundled skill: the pack-relative name plus its SKILL.md one-liner (when known). */
export interface BundleSkillEntry {
  name: string;
  description?: string;
  description_i18n?: Record<string, string>;
}

interface SkillsProps {
  expertId: string;
  skills: BundleSkillEntry[];
  onNotify(level: "info" | "error", message: string): void;
}

/** 随包技能: card grid, click → SKILL.md sheet. */
export function BundleSkills({ expertId, skills, onNotify }: SkillsProps) {
  const t = useT();
  const l10n = useExpertL10n();
  const [view, setView] = useState<{ name: string; body: string | null } | null>(null);

  const open = (name: string) => {
    setView({ name, body: null });
    invoke("experts:readSkill", { id: expertId, name })
      .then((body: string) => setView({ name, body }))
      .catch((e: unknown) => {
        setView(null);
        onNotify("error", e instanceof Error ? e.message : String(e));
      });
  };

  const current = view ? skills.find((s) => s.name === view.name) : undefined;

  return (
    <section className="nd-team-section">
      <h3>
        <Icon name="skill" size={14} />
        {t("experts.bundle.skillsTitle")}
        <span className="nd-bundle-count">{t("experts.bundle.skillsCount", { count: skills.length })}</span>
      </h3>
      <div className="nd-bundle-grid">
        {skills.map((s) => (
          <button key={s.name} type="button" className="nd-bundle-card" title={t("experts.bundle.viewHint")} onClick={() => open(s.name)}>
            <span className="nd-bundle-ico">
              <Icon name="skill" size={14} />
            </span>
            <span className="nd-bundle-text">
              <span className="nd-bundle-name">
                {s.name}
                <span className="nd-bundle-badge">{t("experts.bundle.badgeSkill")}</span>
              </span>
              <span className="nd-bundle-desc">{l10n(s.description ?? "", s.description_i18n) || t("experts.bundle.skillFallback")}</span>
            </span>
          </button>
        ))}
      </div>
      {view ? (
        <div className="nd-overlay nd-bin-viewer-overlay" onMouseDown={() => setView(null)}>
          <div
            className="nd-dialog nd-skill-detail-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-skill-install-head">
              <div className="nd-skill-install-identity">
                <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(view.name)}` }}>
                  {iconLetters(view.name)}
                </div>
                <div>
                  <h2>{displayTitle(view.name)}</h2>
                  <p className="nd-skill-install-meta">
                    {[t("experts.bundle.badgeSkill"), view.name].join(" · ")}
                  </p>
                </div>
              </div>
              <button type="button" className="icon-btn" aria-label={t("experts.detail.close")} onClick={() => setView(null)}>
                <Icon name="x" size={14} />
              </button>
            </header>
            <p className="nd-skill-install-desc">
              {current ? l10n(current.description ?? "", current.description_i18n) || t("experts.bundle.skillFallback") : ""}
            </p>
            <div className="nd-skill-detail-body">
              {view.body === null ? (
                <div className="nd-skill-detail-body-loading" role="status">
                  <span className="spinner" aria-hidden />
                  <span>{t("experts.bundle.loading")}</span>
                </div>
              ) : view.body.trim() ? (
                <Markdown text={view.body} streaming={false} />
              ) : (
                <p className="nd-skill-detail-body-empty">{t("skills.detail.noBody")}</p>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

interface BinsProps {
  expertId: string;
  bins: string[];
  /** Author-supplied explanation of what the scripts are for (pack-level). */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale (metadata `binNote_i18n`). */
  binNote_i18n?: Record<string, string>;
  onNotify(level: "info" | "error", message: string): void;
}

/** 随包脚本: same card grid as skills, click → source sheet. Preview works pre-install
    (pack source) and post-install (the copy that actually runs). */
export function BundleBins({ expertId, bins, binNote, binNote_i18n, onNotify }: BinsProps) {
  const t = useT();
  const l10n = useExpertL10n();
  const [view, setView] = useState<{ rel: string; content: string | null } | null>(null);

  const openBin = (rel: string) => {
    setView({ rel, content: null });
    invoke("experts:readBin", { id: expertId, rel })
      .then((content: string) => setView({ rel, content }))
      .catch((e: unknown) => {
        setView(null);
        onNotify("error", e instanceof Error ? e.message : String(e));
      });
  };

  const note = l10n(binNote ?? "", binNote_i18n) || t("experts.bundle.binFallback");

  return (
    <section className="nd-team-section">
      <h3>
        <Icon name="terminal" size={14} />
        {t("experts.bundle.binsTitle")}
        <span className="nd-bundle-count">{t("experts.bundle.binsCount", { count: bins.length })}</span>
      </h3>
      <div className="nd-bundle-grid">
        {bins.map((rel) => (
          <button
            key={rel}
            type="button"
            className="nd-bundle-card"
            title={t("experts.bundle.viewHint")}
            onClick={() => openBin(rel)}
          >
            <span className="nd-bundle-ico">
              <Icon name="terminal" size={14} />
            </span>
            <span className="nd-bundle-text">
              <span className="nd-bundle-name">
                {rel}
                <span className="nd-bundle-badge">{t("experts.bundle.badgeScript")}</span>
              </span>
              <span className="nd-bundle-desc">{note}</span>
            </span>
          </button>
        ))}
      </div>
      {view ? (
        <div className="nd-overlay nd-bin-viewer-overlay" onMouseDown={() => setView(null)}>
          <div
            className="nd-dialog nd-skill-detail-dialog nd-bundle-code-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-skill-install-head">
              <div className="nd-skill-install-identity">
                <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(view.rel)}` }}>
                  <Icon name="terminal" size={16} />
                </div>
                <div>
                  <h2>{view.rel}</h2>
                  <p className="nd-skill-install-meta">{t("experts.bundle.badgeScript")}</p>
                </div>
              </div>
              <button type="button" className="icon-btn" aria-label={t("experts.detail.close")} onClick={() => setView(null)}>
                <Icon name="x" size={14} />
              </button>
            </header>
            <p className="nd-skill-install-desc">{note}</p>
            <div className="nd-skill-detail-body">
              {view.content === null ? (
                <div className="nd-skill-detail-body-loading" role="status">
                  <span className="spinner" aria-hidden />
                  <span>{t("experts.bundle.loading")}</span>
                </div>
              ) : (
                <pre className="nd-bundle-code">{view.content}</pre>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
