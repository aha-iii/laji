// Team detail sheet — roster + SOP routes + quality gates.
// Mirrors the expert detail sheet layout so the two read as one family.

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { ExpertBundledSkill, TeamGateCard, TeamMemberCard, TeamRouteCard } from "../../shared/desktop-messages";
import type { ExpertAuthor, LocalizedText } from "../../shared/expert-format";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { BundleBins, BundleSkills } from "./ExpertBundle";
import { ExpertAvatarMark, useExpertL10n, useLocalizedText } from "./ExpertAvatar";

export interface TeamDetailTarget {
  id: string;
  name: string;
  description: string;
  version?: string;
  catalog?: "bundled" | "remote";
  /** Author attribution; rendered as a footer line when the pack declares one. */
  author?: ExpertAuthor;
  tags?: LocalizedText[];
  prompts?: LocalizedText[];
  /** "Start with this" prompt, offered as a one-click copy. */
  defaultPrompt?: string;
  defaultPrompt_i18n?: Record<string, string>;
  /** Team avatar as a data URI; absent = the fallback icon. */
  avatar?: string;
  members: TeamMemberCard[];
  routes: TeamRouteCard[];
  /** Skills shipped with the pack, scoped to this team. */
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
}

interface Props {
  target: TeamDetailTarget;
  busy: boolean;
  onClose(): void;
  /** Copy a prompt to the clipboard so the user can paste it into the composer. */
  onUsePrompt?(prompt: string): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function TeamDetailDialog({ target, busy, onClose, onUsePrompt, onNotify }: Props) {
  const t = useT();
  const l10n = useExpertL10n();
  const lt = useLocalizedText();
  const memberById = new Map(target.members.map((m) => [m.id, m]));
  const memberName = (m: TeamMemberCard): string => l10n(m.name, m.name_i18n);
  const memberProfession = (m: TeamMemberCard): string => l10n(m.profession, m.profession_i18n);

  const defaultPrompt = target.defaultPrompt
    ? l10n(target.defaultPrompt, target.defaultPrompt_i18n)
    : undefined;
  // Same merge as the single-expert sheet: the "start with this" prompt is the first row
  // of one list, not a highlighted block that reads as pre-selected.
  const promptList: string[] = defaultPrompt ? [defaultPrompt] : [];
  for (const p of target.prompts ?? []) {
    const v = lt(p);
    if (v && !promptList.includes(v)) promptList.push(v);
  }
  const binCount = target.bundledBins?.length ?? 0;
  // 「内置」says nothing the hub doesn't already make obvious; remote teams keep their label.
  const catalogKey: MessageKey | null = target.catalog === "remote" ? "experts.catalog.remote" : null;
  const metaParts = [
    t("experts.team.memberCount", { count: target.members.length }),
    catalogKey ? t(catalogKey) : null,
    target.version ? t("experts.version", { version: target.version }) : null,
  ].filter(Boolean);

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div
        className="nd-dialog nd-team-detail-dialog"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-team-detail-hero">
          <ExpertAvatarMark
            id={target.id}
            avatar={target.avatar}
            className="nd-team-detail-avatar"
            fallback={<Icon name="users" size={26} />}
          />
          <div className="nd-team-detail-identity">
            <h2>{target.name}</h2>
            <p className="nd-team-detail-meta">{metaParts.join(" · ")}</p>
          </div>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("experts.detail.close")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-team-detail-scroll">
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
            <div className="nd-team-prompts">
              {promptList.map((prompt, i) =>
                promptRow(t, prompt, `prompt-${i}`, prompt, busy, onUsePrompt),
              )}
            </div>
          ) : null}

          <section className="nd-team-section">
            <h3>
              <Icon name="users" size={14} />
              {t("experts.team.membersTitle")}
            </h3>
            <div className="nd-team-members">
              {target.members.map((m) => (
                <div key={m.id} className="nd-team-member">
                  <ExpertAvatarMark id={m.id} avatar={m.avatar} className="nd-team-member-avatar" />
                  <div className="nd-team-member-text">
                    <b>
                      {memberProfession(m) || memberName(m)}
                      {m.role === "lead" ? <span className="nd-team-lead-badge">{t("experts.team.lead")}</span> : null}
                    </b>
                    <small>{memberName(m)}</small>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Bundled payload summary — installed alongside the team. Two sections on purpose:
              skills and scripts differ in where they land and in what they can do. */}
          {((target.bundledSkills?.length ?? 0) > 0 || binCount > 0) ? (
            <>
              {target.bundledSkills && target.bundledSkills.length > 0 ? (
                <BundleSkills expertId={target.id} skills={target.bundledSkills} onNotify={onNotify} />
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

          {target.routes.length > 0 ? (
            <section className="nd-team-section">
              <h3>
                <Icon name="refresh" size={14} />
                {t("experts.team.workflowTitle")}
              </h3>
              <ul className="nd-team-routes">
                {target.routes.map((r) => (
                  <li key={r.id}>
                    <b>{r.when || r.id}</b>
                    <span className="nd-team-route-flow">
                      {r.flow.map((step, i) => (
                        <span key={step} className="nd-team-route-step">
                          {i > 0 ? <em>→</em> : null}
                          {memberLabel(memberById, step, memberProfession, memberName)}
                        </span>
                      ))}
                    </span>
                    {r.gates && r.gates.length > 0 ? (
                      <ul className="nd-team-gates">
                        {r.gates.map((gate, i) => (
                          <li key={`${r.id}-gate-${i}`} className="nd-team-gate">
                            <div className="nd-team-gate-head">
                              <Icon name="shield" size={12} />
                              <span>
                                {gate.after
                                  ? t("experts.team.gateAfter", {
                                      name: memberLabel(memberById, gate.after, memberProfession, memberName),
                                    })
                                  : t("experts.team.gateWholeRoute")}
                              </span>
                              <span className={`nd-team-gate-policy nd-team-gate-policy-${gate.onFail}`}>
                                {gatePolicyLabel(t, gate)}
                              </span>
                            </div>
                            <ul className="nd-team-gate-reqs">
                              {gate.require.map((req) => (
                                <li key={req}>{req}</li>
                              ))}
                            </ul>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {target.author ? (
            <p className="nd-expert-author">
              <Icon name="users" size={12} />
              {t("experts.author", { name: target.author.name })}
              {target.author.email ? <span className="nd-expert-author-sub">{target.author.email}</span> : null}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** One prompt pill. Clicking copies it — the composer is where a prompt actually gets used. */
function promptRow(
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
  value: string,
  key: string,
  label: string,
  busy: boolean,
  onUsePrompt?: (prompt: string) => void,
) {
  return (
    <button
      key={key}
      type="button"
      className="nd-team-prompt"
      disabled={busy || !onUsePrompt}
      title={t("experts.prompt.use")}
      onClick={() => onUsePrompt?.(value)}
    >
      <span>{label}</span>
      <Icon name="copy" size={12} />
    </button>
  );
}

function memberLabel(
  memberById: Map<string, TeamMemberCard>,
  id: string,
  professionOf: (m: TeamMemberCard) => string,
  nameOf: (m: TeamMemberCard) => string,
): string {
  const m = memberById.get(id);
  if (!m) return id;
  return professionOf(m) || nameOf(m);
}

/**
 * One-line rejection policy. Mirrors the wording the compiled playbook gives the model, so the
 * sheet and the runtime instruction never drift apart.
 */
function gatePolicyLabel(
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
  gate: TeamGateCard,
): string {
  if (gate.onFail === "retry") {
    return t("experts.team.gateRetry", { rounds: gate.maxRounds ?? 2 });
  }
  return t(gate.onFail === "escalate" ? "experts.team.gateEscalate" : "experts.team.gateAbort");
}
