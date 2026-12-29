// Expert pack detail sheet — summary + sample prompts; install from market when needed.

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { ExpertAuthor, LocalizedText } from "../../shared/expert-format";
import type { ExpertBundledSkill } from "../../shared/desktop-messages";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { BundleBins, BundleSkills } from "./ExpertBundle";
import { ExpertAvatarMark, useExpertL10n, useLocalizedText } from "./ExpertAvatar";

export interface ExpertDetailTarget {
  id: string;
  name: string;
  description: string;
  version?: string;
  catalog?: "bundled" | "remote";
  /** Job title of a single-role expert. */
  profession?: string;
  profession_i18n?: Record<string, string>;
  /** Author attribution; rendered as a footer line when the pack declares one. */
  author?: ExpertAuthor;
  tags?: LocalizedText[];
  prompts?: LocalizedText[];
  /** "Start with this" prompt, offered as a one-click copy. */
  defaultPrompt?: string;
  defaultPrompt_i18n?: Record<string, string>;
  /** Pack avatar as a data URI; absent = the generated letter mark. */
  avatar?: string;
  /** Skills the pack brings into the global skills catalog. */
  bundledSkills?: ExpertBundledSkill[];
  /** Reference files the pack copies into `expert-assets/<id>/`. */
  assetCount?: number;
  /** Scripts the pack installs into `expert-bin/<id>/`; these run on this machine. */
  bundledBins?: string[];
  /** Authored note on what the bundled scripts do. */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale. */
  binNote_i18n?: Record<string, string>;
  installed: boolean;
  active: boolean;
  custom: boolean;
  /** Load persona from market catalog when true. */
  fromMarket: boolean;
}

interface Props {
  target: ExpertDetailTarget;
  busy: boolean;
  onClose(): void;
  onEdit?(): void;
  /** Copy a prompt to the clipboard so the user can paste it into the composer. */
  onUsePrompt?(prompt: string): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function ExpertDetailDialog({ target, busy, onClose, onEdit, onUsePrompt, onNotify }: Props) {
  const t = useT();
  const l10n = useExpertL10n();
  const lt = useLocalizedText();
  // 「内置」adds nothing for bundled packs (the hub they came from is obvious); remote packs
  // keep their source label. Install lives on the card's + button, not in this sheet.
  const catalogKey: MessageKey | null = target.catalog === "remote" ? "experts.catalog.remote" : null;

  const metaParts = [
    target.profession ? l10n(target.profession, target.profession_i18n) : null,
    catalogKey ? t(catalogKey) : null,
    target.version ? t("experts.version", { version: target.version }) : null,
  ].filter(Boolean);

  const defaultPrompt = target.defaultPrompt
    ? l10n(target.defaultPrompt, target.defaultPrompt_i18n)
    : undefined;
  // Every prompt — the "start with this" one first — lives in the same list with the same
  // row styling. A separate highlighted block above the list read as a pre-selected row
  // and hid the first sample from the list it belongs to.
  const promptList: string[] = defaultPrompt ? [defaultPrompt] : [];
  for (const p of target.prompts ?? []) {
    const v = lt(p);
    if (v && !promptList.includes(v)) promptList.push(v);
  }
  const skillCount = target.bundledSkills?.length ?? 0;
  const binCount = target.bundledBins?.length ?? 0;
  const hasBundle = skillCount > 0 || binCount > 0;

  const promptButton = (prompt: string, key: string, label: string) => (
    <button
      key={key}
      type="button"
      className="nd-team-prompt"
      disabled={busy || !onUsePrompt}
      title={t("experts.prompt.use")}
      onClick={() => onUsePrompt?.(prompt)}
    >
      <span>{label}</span>
      <Icon name="copy" size={12} />
    </button>
  );

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div
        className="nd-dialog nd-team-detail-dialog nd-expert-detail-dialog"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-team-detail-hero">
          <ExpertAvatarMark id={target.id} avatar={target.avatar} className="nd-team-detail-avatar" />
          <div className="nd-team-detail-identity">
            <h2>{target.name}</h2>
            {metaParts.length > 0 ? <p className="nd-team-detail-meta">{metaParts.join(" · ")}</p> : null}
          </div>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("experts.detail.close")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-team-detail-scroll">
          {target.custom && onEdit ? (
            <div className="nd-expert-detail-cta">
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onEdit}>
                {t("experts.edit")}
              </button>
            </div>
          ) : null}

          {target.description ? <p className="nd-skill-install-desc">{target.description}</p> : null}

          {target.tags && target.tags.length > 0 ? (
            <div className="nd-expert-detail-tags">
              {target.tags.map((tag, i) => (
                <span key={`${tag.base}-${i}`} className="nd-skill-tile-tag">
                  {lt(tag)}
                </span>
              ))}
            </div>
          ) : null}

          {promptList.length > 0 ? (
            <section className="nd-expert-detail-prompts">
              <h3>
                <Icon name="sparkles" size={14} />
                {t("experts.detail.promptsTitle")}
              </h3>
              <div className="nd-team-prompts">
                {promptList.map((prompt, i) => promptButton(prompt, `prompt-${i}`, prompt))}
              </div>
            </section>
          ) : null}

          {/* Bundled payload: skills are scoped to this expert (the hub list hides them),
              scripts land in `expert-bin/<id>/` — separate sections, each card opens an
              in-place dialog. */}
          {hasBundle ? (
            <>
              {skillCount > 0 ? (
                <BundleSkills expertId={target.id} skills={target.bundledSkills!} onNotify={onNotify} />
              ) : null}
              {binCount > 0 ? (
                <BundleBins
                  expertId={target.id}
                  bins={target.bundledBins!}
                  binNote={target.binNote}
                  binNote_i18n={target.binNote_i18n}
                  onNotify={onNotify}
                />
              ) : null}
            </>
          ) : null}

          {target.author ? (
            <p className="nd-expert-author">
              <Icon name="users" size={12} />
              {t("experts.author", { name: target.author.name })}
              {target.author.email ? <span className="nd-expert-author-sub">{target.author.email}</span> : null}
              {target.author.url ? <span className="nd-expert-author-sub">{target.author.url}</span> : null}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
