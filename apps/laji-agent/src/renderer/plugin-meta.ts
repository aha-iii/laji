// Display helpers shared by the workshop grid and its detail dialog: category
// ids arrive in three vocabularies (DSH, AstrBot, the bundled catalog) and star
// counts need the same abbreviation in both places.

import type { MessageKey } from "./i18n";

const CATEGORY_LABELS: Record<string, MessageKey> = {
  tools: "workshop.cat.tools",
  utilities: "workshop.cat.utilities",
  productivity: "workshop.cat.productivity",
  memory: "workshop.cat.memory",
  search: "workshop.cat.search",
  dev: "workshop.cat.dev",
  notify: "workshop.cat.notify",
  office: "workshop.cat.office",
  agents: "workshop.cat.agents",
  creator: "workshop.cat.creator",
  vision: "workshop.cat.vision",
  skin: "workshop.cat.skin",
  entertainment: "workshop.cat.entertainment",
  ai_tools: "workshop.cat.aiTools",
  integrations: "workshop.cat.integrations",
  misc: "workshop.cat.misc",
};

/** Unknown ids render verbatim — the bundled catalog's own Chinese words rely on it. */
export function categoryLabel(key: string, t: (k: MessageKey) => string): string {
  const label = CATEGORY_LABELS[key];
  return label ? t(label) : key;
}

/** 50642 → "50.6k": the tag is a few characters wide, exact counts are noise. */
export function formatStars(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
}

/** `https://github.com/owner/repo[/…]` → `owner/repo` (the host is redundant in a tag). */
export function shortRepo(url: string): string {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/#?]+)/i.exec(url.trim());
  if (m) return `${m[1]}/${m[2]}`;
  return url.replace(/^https?:\/\//i, "");
}

/**
 * "Why can't I install this?" in the user's language.
 *
 * Main reports a machine kind plus a Chinese sentence; the UI translates the
 * kind so an English build does not show a Chinese wall, and falls back to the
 * raw sentence only for kinds this build does not know yet.
 */
/**
 * Why a row cannot be installed, in words.
 *
 * `dsh-runtime` now means "we tried to be the host and the plugin did not run",
 * and the caller passes the bridge's own error as `fallback` — that line is worth
 * more than any generic sentence, so it wins when present.
 */
export function unavailableText(
  kind: string | undefined,
  fallback: string | undefined,
  t: (k: MessageKey) => string,
): string {
  const reason = fallback?.trim() ?? "";
  if (kind === "dsh-runtime") return reason !== "" ? reason : t("workshop.kind.dshRuntime");
  if (kind === "bot-runtime") return reason !== "" ? reason : t("workshop.kind.botRuntime");
  if (kind === "no-skills") return reason !== "" ? reason : t("workshop.kind.noSkills");
  if (kind === "no-build") return reason !== "" ? reason : t("workshop.kind.noBuild");
  return reason !== "" ? reason : t("workshop.kind.noSkills");
}
