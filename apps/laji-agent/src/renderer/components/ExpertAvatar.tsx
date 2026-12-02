// Shared avatar + localization helpers for the experts hub.
//
// Avatars reach the renderer as data URIs (the pack installer inlines them; CSP is
// `img-src 'self' data: blob: https:`), so every avatar slot must be ready to fall back to the
// generated letter mark when a pack ships none — a missing image must never leave a blank tile.

import { useLocale } from "../i18n";
import { pickLocalized } from "../../shared/expert-format";
import type { LocalizedText } from "../../shared/expert-format";
import type { TeamMemberCard } from "../../shared/desktop-messages";

/** Stable hue per id so auto-generated marks stay recognizable across sessions. */
export function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

/** Two-letter mark for an id (`software-qa-engineer` → `SQ`). */
export function expertMark(id: string): string {
  const parts = id.split("-").filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (id[0] ?? "?").toUpperCase();
}

/**
 * Resolve a pack's localized name / description for the active UI locale.
 * Base strings stay canonical in `metadata.json`; translations never override them silently.
 */
export function useExpertL10n(): (base: string, localized?: Record<string, string>) => string {
  const locale = useLocale();
  return (base, localized) => pickLocalized(base, localized, locale);
}

/**
 * Same resolution for metadata's `{ base, i18n }` entries (`tags` / `prompts`), which carry
 * their own locale map instead of a sibling `_i18n` field.
 */
export function useLocalizedText(): (text: LocalizedText) => string {
  const l10n = useExpertL10n();
  return (text) => l10n(text.base, text.i18n);
}

interface AvatarMarkProps {
  id: string;
  avatar?: string;
  /** Variant class controlling the box size/shape (`nd-skill-tile-icon`, `nd-team-member-avatar`, …). */
  className: string;
  /** Optional extra inline style, e.g. the size variant of a slot. */
  style?: React.CSSProperties;
  /** Rendered instead of the letter mark when no avatar is available (e.g. an icon). */
  fallback?: React.ReactNode;
}

export function ExpertAvatarMark({ id, avatar, className, style, fallback }: AvatarMarkProps) {
  if (avatar) {
    return (
      <div className={`${className} has-img`} style={style} aria-hidden="true">
        <img src={avatar} alt="" />
      </div>
    );
  }
  return (
    <div className={className} style={{ ...style, ["--skill-h" as string]: `${avatarHue(id)}` }} aria-hidden="true">
      {fallback ?? expertMark(id)}
    </div>
  );
}

/** Overlapping roster strip used on team cards. */
export function TeamAvatarStrip({ members, max = 3 }: { members: TeamMemberCard[]; max?: number }) {
  const shown = members.slice(0, max);
  const rest = members.length - shown.length;
  return (
    <div className="nd-team-strip">
      {shown.map((m) => (
        <ExpertAvatarMark
          key={m.id}
          id={m.id}
          avatar={m.avatar}
          className="nd-team-strip-avatar"
          style={{ marginLeft: m.id === shown[0]?.id ? 0 : undefined }}
        />
      ))}
      {rest > 0 ? <div className="nd-team-strip-more">+{rest}</div> : null}
    </div>
  );
}
