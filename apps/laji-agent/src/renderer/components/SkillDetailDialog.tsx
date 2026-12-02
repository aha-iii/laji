// Skill pack detail sheet — read-only preview: SKILL.md body + payload sections.
//
// Sections follow the expert detail sheet's 「随包技能 / 随包脚本」 pattern (C in the
// skill-hub prototype): the body stays primary, and references / scripts / assets
// render as the same two-column card grid; clicking a card opens an in-place
// viewer that reuses this very dialog skeleton, so reading a pack file looks
// exactly like reading the skill itself.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { Markdown } from "@nerve-ext/webview/components/Markdown";

import type { SkillMarketEntry, SkillPackContents } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

interface Props {
  entry: SkillMarketEntry;
  busy: boolean;
  onClose(): void;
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

const SECTIONS: { key: "references" | "scripts" | "assets"; title: MessageKey; icon: "file" | "terminal" | "box"; badge: MessageKey }[] = [
  { key: "references", title: "skills.detail.refsTitle", icon: "file", badge: "skills.detail.badgeRef" },
  { key: "scripts", title: "skills.detail.scriptsTitle", icon: "terminal", badge: "skills.detail.badgeScript" },
  { key: "assets", title: "skills.detail.assetsTitle", icon: "box", badge: "skills.detail.badgeAsset" },
];

export function SkillDetailDialog({ entry, busy, onClose }: Props) {
  const t = useT();
  const catalogKey: MessageKey = entry.catalog === "bundled" ? "skills.catalog.bundled" : "skills.catalog.remote";
  const [bodyMarkdown, setBodyMarkdown] = useState<string | null>(null);
  const [contents, setContents] = useState<SkillPackContents | null>(null);
  const [viewing, setViewing] = useState<{ rel: string; content: string | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setBodyMarkdown(null);
    setContents(null);
    setViewing(null);
    void invoke("skills:readMarketBody", { id: entry.id })
      .then((body) => {
        if (!cancelled) setBodyMarkdown(body.trim());
      })
      .catch(() => {
        if (!cancelled) setBodyMarkdown("");
      });
    void invoke("skills:packContents", { id: entry.id })
      .then((c) => {
        if (!cancelled) setContents(c);
      })
      .catch(() => {
        if (!cancelled) setContents({ references: [], scripts: [], assets: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [entry.id]);

  const openFile = (rel: string) => {
    setViewing({ rel, content: null });
    invoke("skills:readPackFile", { id: entry.id, rel })
      .then((content: string) => setViewing({ rel, content }))
      .catch(() => setViewing({ rel, content: "" }));
  };

  const hasSections = SECTIONS.some((s) => (contents?.[s.key]?.length ?? 0) > 0);

  return (
    <>
      <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-detail-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-skill-install-head">
          <div className="nd-skill-install-identity">
            <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
              {skillIconLetter(entry.name)}
            </div>
            <div>
              <h2>{displayTitle(entry.name)}</h2>
              <p className="nd-skill-install-meta">
                {[entry.publisher, t(catalogKey)].filter(Boolean).join(" · ")}
                {entry.version ? ` · ${t("skills.version", { version: entry.version })}` : ""}
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("skills.detail.close")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        {entry.description ? <p className="nd-skill-install-desc">{entry.description}</p> : null}

        <div className="nd-skill-detail-body">
          {bodyMarkdown === null ? (
            <div className="nd-skill-detail-body-loading" role="status">
              <span className="spinner" aria-hidden />
              <span>{t("skills.detail.loading")}</span>
            </div>
          ) : bodyMarkdown ? (
            <Markdown text={bodyMarkdown} streaming={false} />
          ) : (
            <p className="nd-skill-detail-body-empty">{t("skills.detail.noBody")}</p>
          )}

          {contents !== null && hasSections
            ? SECTIONS.map((s) => {
                const files = contents[s.key];
                if (files.length === 0) return null;
                return (
                  <section key={s.key} className="nd-skill-detail-sec">
                    <h4>
                      <Icon name={s.icon} size={13} />
                      {t(s.title)}
                      <span className="nd-skill-detail-sec-count">{t("skills.detail.itemsCount", { count: files.length })}</span>
                    </h4>
                    <div className="nd-bundle-grid">
                      {files.map((rel) => (
                        <button key={rel} type="button" className="nd-bundle-card" title={t("skills.detail.viewHint")} onClick={() => openFile(rel)}>
                          <span className="nd-bundle-ico">
                            <Icon name={s.icon} size={14} />
                          </span>
                          <span className="nd-bundle-text">
                            <span className="nd-bundle-name">
                              {rel}
                              <span className="nd-bundle-badge">{t(s.badge)}</span>
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                );
              })
            : null}
        </div>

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

      {viewing !== null ? (
        <div className="nd-overlay nd-bin-viewer-overlay" onMouseDown={() => setViewing(null)}>
          <div
            className={`nd-dialog nd-skill-detail-dialog${viewing.content !== null && !viewing.rel.endsWith(".md") ? " nd-bundle-code-dialog" : ""}`}
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-skill-install-head">
              <div className="nd-skill-install-identity">
                <div className="nd-skill-tile-icon lg" style={{ ["--skill-h" as string]: `${avatarHue(viewing.rel)}` }}>
                  <Icon name={viewing.rel.startsWith("scripts/") ? "terminal" : "file"} size={16} />
                </div>
                <div>
                  <h2>{viewing.rel}</h2>
                  <p className="nd-skill-install-meta">{displayTitle(entry.name)}</p>
                </div>
              </div>
              <button type="button" className="icon-btn" aria-label={t("skills.detail.close")} onClick={() => setViewing(null)}>
                <Icon name="x" size={14} />
              </button>
            </header>
            <div className="nd-skill-detail-body">
              {viewing.content === null ? (
                <div className="nd-skill-detail-body-loading" role="status">
                  <span className="spinner" aria-hidden />
                  <span>{t("skills.detail.loading")}</span>
                </div>
              ) : viewing.rel.endsWith(".md") ? (
                <Markdown text={viewing.content} streaming={false} />
              ) : (
                <pre className="nd-bundle-code">{viewing.content}</pre>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
