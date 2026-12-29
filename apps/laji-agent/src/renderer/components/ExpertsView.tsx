// Experts hub: market + installed personas; layout aligned with SkillsView.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type {
  ExpertCard,
  ExpertListView,
  ExpertMarketEntry,
  ExpertMarketView,
  TeamMemberCard,
} from "../../shared/desktop-messages";
import type { LocalizedText } from "../../shared/expert-format";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { ExpertAvatarMark, TeamAvatarStrip, useExpertL10n, useLocalizedText } from "./ExpertAvatar";
import { confirmDialog } from "./confirmBus";
import { ExpertDetailDialog, type ExpertDetailTarget } from "./ExpertDetailDialog";
import { ExpertEditorDialog, type ExpertEditorMode } from "./ExpertEditorDialog";
import { TeamDetailDialog, type TeamDetailTarget } from "./TeamDetailDialog";

interface Props {
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
}

type HubView = "market" | "installed";
/** Market sub-tab: single-role experts vs multi-role teams. */
type MarketKind = "experts" | "teams";
/** Bundled domain order — matches the shipped packs so chips never reshuffle. */
const DOMAIN_ORDER = ["开发", "财经", "日常工作", "产品设计", "游戏"];

interface EditorState {
  mode: ExpertEditorMode;
  expertId?: string;
  initialText?: string;
}

export function ExpertsView({ onNotify }: Props) {
  const t = useT();
  const l10n = useExpertL10n();
  const [hubView, setHubView] = useState<HubView>("market");
  const [installed, setInstalled] = useState<ExpertListView | null>(null);
  const [market, setMarket] = useState<ExpertMarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<ExpertDetailTarget | null>(null);
  const [teamTarget, setTeamTarget] = useState<TeamDetailTarget | null>(null);
  const [marketKind, setMarketKind] = useState<MarketKind>("experts");
  /** null = 全部领域. Cleared automatically when the active chip disappears. */
  const [marketDomain, setMarketDomain] = useState<string | null>(null);

  const refresh = useCallback((force = false) => {
    setError(null);
    Promise.all([invoke("experts:list", {}), invoke("experts:market", { refresh: force })]).then(
      ([list, mkt]) => {
        setInstalled(list);
        setMarket(mkt);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!addMenuOpen) return;
    const close = () => setAddMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [addMenuOpen]);

  const installedIds = useMemo(() => new Set((installed?.experts ?? []).map((e) => e.id)), [installed]);
  const marketExpertIds = useMemo(() => new Set((market?.experts ?? []).map((e) => e.id)), [market]);
  /** Roster lookup so installed team cards can render the same avatar strip as market cards. */
  const teamMembersById = useMemo(() => {
    const map = new Map<string, TeamMemberCard[]>();
    for (const e of market?.experts ?? []) {
      if (e.kind === "team" && e.members) map.set(e.id, e.members);
    }
    return map;
  }, [market]);

  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (installed?.experts ?? []).filter((e) => {
      if (q === "") return true;
      return e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || e.description.toLowerCase().includes(q);
    });
  }, [installed, query]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (market?.experts ?? []).filter((e) => {
      const kindMatches = marketKind === "teams" ? e.kind === "team" : e.kind !== "team";
      if (!kindMatches) return false;
      if (marketDomain !== null && (e.domain ?? "") !== marketDomain) return false;
      if (q === "") return true;
      return e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || e.description.toLowerCase().includes(q);
    });
  }, [market, query, marketKind, marketDomain]);

  /**
   * Domain chips are derived from whatever the current sub-tab actually contains, so an
   * empty domain never renders. `DOMAIN_ORDER` keeps the familiar five first; any other
   * domain (third-party packs) sorts after them alphabetically.
   */
  const marketDomains = useMemo(() => {
    const pool = (market?.experts ?? []).filter((e) =>
      marketKind === "teams" ? e.kind === "team" : e.kind !== "team",
    );
    const seen = new Set<string>();
    for (const e of pool) if (e.domain) seen.add(e.domain);
    const listed = DOMAIN_ORDER.filter((d) => seen.has(d));
    const extra = [...seen].filter((d) => !DOMAIN_ORDER.includes(d)).sort();
    return [...listed, ...extra];
  }, [market, marketKind]);

  // A chip can vanish when switching sub-tabs; drop the stale selection instead of showing an empty list.
  useEffect(() => {
    if (marketDomain !== null && !marketDomains.includes(marketDomain)) setMarketDomain(null);
  }, [marketDomain, marketDomains]);

  /** Market sub-tab counts (unfiltered by query, so the badge stays stable while typing). */
  const marketCounts = useMemo(() => {
    let experts = 0;
    let teams = 0;
    for (const e of market?.experts ?? []) {
      if (e.kind === "team") teams += 1;
      else experts += 1;
    }
    return { experts, teams };
  }, [market]);

  const runAction = async (run: () => Promise<void>) => {
    setBusy(true);
    try {
      await run();
      refresh();
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const installMarket = (entry: ExpertMarketEntry) => {
    void runAction(async () => {
      await invoke("experts:install", { id: entry.id });
      onNotify("info", t("experts.installed", { name: entry.name }));
      setHubView("installed");
    });
  };

  /**
   * Native save-as dialog, then export the sample packs as one .zip wherever the
   * user wants. The main process reveals the archive in its folder on success;
   * a dismissed dialog is silent (not an error).
   */
  const downloadTemplates = () => {
    setBusy(true);
    void invoke("experts:downloadTemplates", {})
      .then((res) => {
        if (res === null) {
          onNotify("error", t("experts.templatesUnavailable"));
          return;
        }
        if ("canceled" in res) return;
        onNotify("info", t("experts.templatesSaved", { count: String(res.packs.length), file: res.file }));
      })
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  /** Team market entry → team sheet (roster + SOP). */
  const detailTeamFromMarket = (entry: ExpertMarketEntry): TeamDetailTarget => ({
    id: entry.id,
    name: l10n(entry.name, entry.name_i18n),
    description: l10n(entry.description, entry.description_i18n),
    version: entry.version,
    catalog: entry.catalog,
    author: entry.author,
    tags: entry.tags,
    prompts: entry.prompts,
    defaultPrompt: entry.defaultPrompt,
    defaultPrompt_i18n: entry.defaultPrompt_i18n,
    avatar: entry.avatar,
    members: entry.members ?? [],
    routes: entry.routes ?? [],
    bundledSkills: entry.bundledSkills,
    assetCount: entry.assetCount,
    bundledBins: entry.bundledBins,
    binNote: entry.binNote,
    binNote_i18n: entry.binNote_i18n,
    installed: installedIds.has(entry.id),
    active: installed?.experts.some((e) => e.id === entry.id && e.active) ?? false,
  });

  /**
   * Installed team card → team sheet. The persisted topology on the card is authoritative —
   * a locally uploaded team has no market entry, and previously degraded to a lead-only sheet.
   */
  const detailTeamFromCard = (card: ExpertCard): TeamDetailTarget => {
    const mkt = market?.experts.find((e) => e.id === card.id);
    const members =
      card.members ??
      mkt?.members ??
      (card.lead
        ? [{ id: card.lead, name: card.lead, profession: t("experts.team.lead"), role: "lead" as const }]
        : []);
    return {
      id: card.id,
      name: l10n(card.name, card.name_i18n),
      description: l10n(card.description, card.description_i18n),
      version: mkt?.version,
      catalog: mkt?.catalog,
      author: card.author ?? mkt?.author,
      tags: card.tags ?? mkt?.tags,
      prompts: card.prompts ?? mkt?.prompts,
      defaultPrompt: card.defaultPrompt ?? mkt?.defaultPrompt,
      defaultPrompt_i18n: card.defaultPrompt_i18n ?? mkt?.defaultPrompt_i18n,
      avatar: card.avatar ?? mkt?.avatar,
      members,
      routes: card.routes ?? mkt?.routes ?? [],
      bundledSkills: card.bundledSkills ?? mkt?.bundledSkills,
      assetCount: card.assetCount ?? mkt?.assetCount,
      bundledBins: card.bundledBins ?? mkt?.bundledBins,
      binNote: card.binNote ?? mkt?.binNote,
      binNote_i18n: card.binNote_i18n ?? mkt?.binNote_i18n,
      installed: true,
      active: card.active,
    };
  };

  /** Market/installed card click — routes teams to the team sheet. */
  const openMarketEntry = (entry: ExpertMarketEntry) => {
    if (entry.kind === "team") setTeamTarget(detailTeamFromMarket(entry));
    else setDetailTarget(detailFromMarket(entry));
  };

  const openCard = (card: ExpertCard) => {
    if (card.kind === "team") setTeamTarget(detailTeamFromCard(card));
    else setDetailTarget(detailFromCard(card));
  };

  /**
   * Hub prompts are copied, not run: a prompt only becomes a run through the composer, and the
   * hub has no session to inject into. Copying preserves the pack's own wording and lets the
   * user adjust it first.
   */
  const usePrompt = (prompt: string) => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(prompt);
        onNotify("info", t("experts.prompt.copied"));
      } catch {
        onNotify("error", t("experts.prompt.copyFailed"));
      }
    })();
  };

  /**
   * Domain chips show the pack's own label, localized when a pack ships `domain_i18n` — the
   * five built-in domains are Chinese strings, which read wrong in an English UI.
   */
  const domainLabel = (domain: string): string => {
    for (const e of [...(market?.experts ?? []), ...(installed?.experts ?? [])]) {
      if (e.domain === domain && e.domain_i18n) return l10n(domain, e.domain_i18n);
    }
    return domain;
  };

  const openEdit = async (card: ExpertCard) => {
    setBusy(true);
    try {
      const text = await invoke("experts:read", { id: card.id });
      setEditor({ mode: "edit", expertId: card.id, initialText: text });
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveEditor = (text: string, previousId?: string) => {
    void runAction(async () => {
      await invoke("experts:save", { text, previousId });
      onNotify("info", t("experts.saved"), { archive: false });
      setEditor(null);
    });
  };

  const uploadExpert = () => {
    setAddMenuOpen(false);
    void (async () => {
      try {
        const picked = await invoke("experts:pickUpload", {});
        if (!picked) return;
        setBusy(true);
        // Precheck before anything is written: the user learns about an id
        // collision (or a builtin about to be replaced) from a confirm dialog,
        // not from an error toast after their expert already overwrote one.
        const pre = await invoke("experts:precheckUpload", { sourcePath: picked });
        if (pre.conflict === "plugin") {
          onNotify("error", t("experts.uploadPluginConflict", { id: pre.id }));
          return;
        }
        if (pre.idCollisions.length > 0) {
          onNotify(
            "error",
            t("experts.uploadIdCollision", { ids: pre.idCollisions.join("、") }),
          );
          return;
        }
        const overwrite = pre.conflict !== "none";
        if (overwrite) {
          const ok = await confirmDialog({
            title: t("experts.uploadOverwrite.title"),
            message: t(
              pre.conflict === "bundled-default"
                ? "experts.uploadOverwriteBuiltinConfirm"
                : "experts.uploadOverwriteConfirm",
              { id: pre.id, name: pre.name },
            ),
            confirmLabel: t("common.confirm"),
            danger: true,
          });
          if (!ok) return;
        }
        const res = await invoke("experts:upload", { sourcePath: picked, confirmOverwrite: overwrite });
        const list = await invoke("experts:list", {});
        const card = list.experts.find((e) => e.id === res.id);
        onNotify("info", t("experts.uploaded", { name: card?.name ?? res.id }));
        setInstalled(list);
        setHubView("installed");
        refresh();
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    })();
  };

  const deleteExpert = async (card: ExpertCard) => {
    const ok = await confirmDialog({
      title: t("experts.delete.title"),
      message: t("experts.deleteConfirm", { name: card.name }),
      confirmLabel: t("common.remove"),
      danger: true,
    });
    if (!ok) return;
    void runAction(async () => {
      const next = await invoke("experts:delete", { id: card.id });
      setInstalled(next);
      setDetailTarget((cur) => (cur?.id === card.id ? null : cur));
      setTeamTarget((cur) => (cur?.id === card.id ? null : cur));
      onNotify("info", t("experts.deleted", { name: card.name }));
    });
  };

  const installedCount = installed?.experts.length ?? 0;

  const detailFromMarket = (entry: ExpertMarketEntry): ExpertDetailTarget => ({
    id: entry.id,
    name: l10n(entry.name, entry.name_i18n),
    description: l10n(entry.description, entry.description_i18n),
    version: entry.version,
    catalog: entry.catalog,
    profession: entry.profession,
    profession_i18n: entry.profession_i18n,
    author: entry.author,
    tags: entry.tags,
    prompts: entry.prompts,
    defaultPrompt: entry.defaultPrompt,
    defaultPrompt_i18n: entry.defaultPrompt_i18n,
    avatar: entry.avatar,
    bundledSkills: entry.bundledSkills,
    assetCount: entry.assetCount,
    bundledBins: entry.bundledBins,
    binNote: entry.binNote,
    binNote_i18n: entry.binNote_i18n,
    installed: installedIds.has(entry.id),
    active: installed?.experts.some((e) => e.id === entry.id && e.active) ?? false,
    custom: false,
    fromMarket: true,
  });

  const detailFromCard = (card: ExpertCard): ExpertDetailTarget => {
    const mkt = market?.experts.find((e) => e.id === card.id);
    return {
      id: card.id,
      name: l10n(card.name, card.name_i18n),
      description: l10n(card.description, card.description_i18n),
      version: mkt?.version,
      catalog: mkt?.catalog,
      profession: card.profession ?? mkt?.profession,
      profession_i18n: card.profession_i18n ?? mkt?.profession_i18n,
      author: card.author ?? mkt?.author,
      tags: card.tags ?? mkt?.tags,
      prompts: card.prompts ?? mkt?.prompts,
      defaultPrompt: card.defaultPrompt ?? mkt?.defaultPrompt,
      defaultPrompt_i18n: card.defaultPrompt_i18n ?? mkt?.defaultPrompt_i18n,
      avatar: card.avatar ?? mkt?.avatar,
      bundledSkills: card.bundledSkills ?? mkt?.bundledSkills,
      assetCount: card.assetCount ?? mkt?.assetCount,
      bundledBins: card.bundledBins ?? mkt?.bundledBins,
      binNote: card.binNote ?? mkt?.binNote,
      binNote_i18n: card.binNote_i18n ?? mkt?.binNote_i18n,
      installed: true,
      active: card.active,
      custom: card.custom,
      fromMarket: mkt !== undefined,
    };
  };

  const syncDetail = (list: ExpertListView) => {
    setDetailTarget((cur) => {
      if (!cur) return cur;
      const card = list.experts.find((e) => e.id === cur.id);
      if (card) return detailFromCard(card);
      if (cur.fromMarket) {
        const entry = market?.experts.find((e) => e.id === cur.id);
        if (entry) return detailFromMarket(entry);
      }
      return cur;
    });
    setTeamTarget((cur) => {
      if (!cur) return cur;
      const card = list.experts.find((e) => e.id === cur.id);
      if (card) return detailTeamFromCard(card);
      return cur;
    });
  };

  return (
    <div className="nd-page nd-skills-hub">
      <div className="nd-skills-hub-top">
        <div className="nd-cap-hub-search nd-skills-hub-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder={t("experts.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("experts.search")}
          />
        </div>
        <div className="nd-segmented nd-cap-hub-segment" role="tablist" aria-label={t("experts.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={hubView === "market"}
            className={hubView === "market" ? "active" : ""}
            onClick={() => setHubView("market")}
          >
            {t("experts.tab.market")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={hubView === "installed"}
            className={hubView === "installed" ? "active" : ""}
            onClick={() => setHubView("installed")}
          >
            {t("experts.tab.installed")}
            <span className="nd-cap-hub-badge">{installedCount}</span>
          </button>
        </div>
        <div className="nd-skills-hub-top-actions">
          <div className="nd-skills-add-wrap">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              title={t("experts.addExpert")}
              aria-label={t("experts.addExpert")}
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              onClick={(e) => {
                e.stopPropagation();
                setAddMenuOpen((v) => !v);
              }}
            >
              <Icon name="settings" size={14} />
            </button>
            {addMenuOpen ? (
              <div className="nd-skills-add-menu" onClick={(e) => e.stopPropagation()}>
                <button type="button" disabled={busy} onClick={uploadExpert}>
                  {t("experts.uploadExpert")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setAddMenuOpen(false);
                    downloadTemplates();
                  }}
                >
                  {t("experts.downloadTemplates")}
                </button>
              </div>
            ) : null}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("experts.refresh")} onClick={() => refresh(true)}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </div>

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : installed === null || market === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : hubView === "market" ? (
        <>
          <div className="nd-expert-kindbar" role="tablist" aria-label={t("experts.title")}>
            <button
              type="button"
              role="tab"
              aria-selected={marketKind === "experts"}
              className={`nd-expert-kind${marketKind === "experts" ? " active" : ""}`}
              onClick={() => setMarketKind("experts")}
            >
              {t("experts.kind.experts")}
              <span className="nd-cap-hub-badge">{marketCounts.experts}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={marketKind === "teams"}
              className={`nd-expert-kind${marketKind === "teams" ? " active" : ""}`}
              onClick={() => setMarketKind("teams")}
            >
              {t("experts.kind.teams")}
              <span className="nd-cap-hub-badge">{marketCounts.teams}</span>
            </button>
          </div>
          {marketDomains.length > 1 ? (
            <div className="nd-expert-domains" role="group" aria-label={t("experts.domain.all")}>
              <button
                type="button"
                className={`nd-expert-domain${marketDomain === null ? " active" : ""}`}
                onClick={() => setMarketDomain(null)}
              >
                {t("experts.domain.all")}
              </button>
              {marketDomains.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`nd-expert-domain${marketDomain === d ? " active" : ""}`}
                  onClick={() => setMarketDomain(d)}
                >
                  {domainLabel(d)}
                </button>
              ))}
            </div>
          ) : null}
          {filteredMarket.length === 0 ? (
            <div className="nd-page-empty nd-skills-market-empty">
              <p>
                {(market.experts.length ?? 0) === 0
                  ? t("experts.marketEmpty")
                  : query.trim() !== ""
                    ? t("experts.noMatch")
                    : marketDomain !== null
                      ? t("experts.domain.none")
                      : marketKind === "teams"
                        ? t("experts.team.none")
                        : t("experts.noMatch")}
              </p>
            </div>
          ) : (
            <div className="nd-skills-tile-grid">
              {filteredMarket.map((entry) =>
                entry.kind === "team" ? (
                  <TeamTileRow
                    key={entry.id}
                    entry={entry}
                    installed={installedIds.has(entry.id)}
                    busy={busy}
                    onOpen={() => openMarketEntry(entry)}
                    onInstall={() => installMarket(entry)}
                    t={t}
                  />
                ) : (
                  <MarketExpertRow
                    key={entry.id}
                    entry={entry}
                    installed={installedIds.has(entry.id)}
                    busy={busy}
                    onOpen={() => openMarketEntry(entry)}
                    onInstall={() => installMarket(entry)}
                    t={t}
                  />
                ),
              )}
            </div>
          )}
        </>
      ) : (
        <InstalledExpertsSection
          cards={filteredInstalled}
          busy={busy}
          query={query}
          teamMembersById={teamMembersById}
          onBrowse={() => setHubView("market")}
          onUpload={uploadExpert}
          onOpenDetail={openCard}
          onDelete={deleteExpert}
          t={t}
        />
      )}

      {detailTarget ? (
        <ExpertDetailDialog
          target={detailTarget}
          busy={busy}
          onClose={() => setDetailTarget(null)}
          onEdit={
            detailTarget.custom
              ? () => {
                  const card = installed?.experts.find((e) => e.id === detailTarget.id);
                  setDetailTarget(null);
                  if (card) void openEdit(card);
                }
              : undefined
          }
          onUsePrompt={usePrompt}
          onNotify={onNotify}
        />
      ) : null}

      {teamTarget ? (
        <TeamDetailDialog
          target={teamTarget}
          busy={busy}
          onClose={() => setTeamTarget(null)}
          onUsePrompt={usePrompt}
          onNotify={onNotify}
        />
      ) : null}

      {editor ? (
        <ExpertEditorDialog
          mode={editor.mode}
          expertId={editor.expertId}
          initialText={editor.initialText}
          busy={busy}
          onClose={() => setEditor(null)}
          onSave={saveEditor}
        />
      ) : null}
    </div>
  );
}

function MarketExpertRow({
  entry,
  installed,
  busy,
  onOpen,
  onInstall,
  t,
}: {
  entry: ExpertMarketEntry;
  installed: boolean;
  busy: boolean;
  onOpen(): void;
  onInstall(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const l10n = useExpertL10n();
  return (
    <article
      className="nd-skill-tile nd-skill-tile-market"
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      role="button"
      tabIndex={0}
    >
      <div className="nd-skill-tile-head">
        <div className="nd-skill-tile-brand">
          <ExpertAvatarMark id={entry.id} avatar={entry.avatar} className="nd-skill-tile-icon" />
          <h3 className="nd-skill-tile-title">{l10n(entry.name, entry.name_i18n)}</h3>
        </div>
        <button
          type="button"
          className={`nd-skill-tile-add${installed ? " done" : ""}`}
          disabled={busy || installed}
          title={installed ? t("experts.installedBadge") : t("experts.install")}
          aria-label={installed ? t("experts.installedBadge") : t("experts.install")}
          onClick={(e) => {
            e.stopPropagation();
            if (installed) onOpen();
            else onInstall();
          }}
        >
          {installed ? <Icon name="check" size={13} /> : <Icon name="plus" size={13} />}
        </button>
      </div>
      <p className="nd-skill-tile-desc">{l10n(entry.description, entry.description_i18n)}</p>
      <TagRow tags={entry.tags} l10n={l10n} />
    </article>
  );
}

function TeamTileRow({
  entry,
  installed,
  busy,
  onOpen,
  onInstall,
  t,
}: {
  entry: ExpertMarketEntry;
  installed: boolean;
  busy: boolean;
  onOpen(): void;
  onInstall(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const l10n = useExpertL10n();
  const members = entry.members ?? [];
  return (
    <article
      className="nd-skill-tile nd-skill-tile-market nd-skill-tile-team"
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      role="button"
      tabIndex={0}
    >
      <div className="nd-skill-tile-head">
        <div className="nd-skill-tile-brand">
          <TeamAvatarStrip members={members} />
          <h3 className="nd-skill-tile-title">
            {l10n(entry.name, entry.name_i18n)}
            <span className="nd-team-badge">{t("experts.kind.teams")}</span>
          </h3>
        </div>
        <button
          type="button"
          className={`nd-skill-tile-add${installed ? " done" : ""}`}
          disabled={busy || installed}
          title={installed ? t("experts.installedBadge") : t("experts.install")}
          aria-label={installed ? t("experts.installedBadge") : t("experts.install")}
          onClick={(e) => {
            e.stopPropagation();
            if (installed) onOpen();
            else onInstall();
          }}
        >
          {installed ? <Icon name="check" size={13} /> : <Icon name="plus" size={13} />}
        </button>
      </div>
      <p className="nd-skill-tile-desc">{l10n(entry.description, entry.description_i18n)}</p>
      <TagRow tags={entry.tags} l10n={l10n} />
    </article>
  );
}

/** Card footer = the pack's own tags (same chips the detail sheet shows), nothing else. */
function TagRow({
  tags,
  l10n,
}: {
  tags?: LocalizedText[];
  l10n: (base: string, i18n?: Record<string, string>) => string;
}) {
  if (!tags || tags.length === 0) return null;
  return (
    <div className="nd-skill-tile-foot">
      {tags.map((tag, i) => (
        <span key={`${tag.base}-${i}`} className="nd-skill-tile-tag">
          {l10n(tag.base, tag.i18n)}
        </span>
      ))}
    </div>
  );
}

function InstalledExpertsSection({
  cards,
  busy,
  query,
  teamMembersById,
  onBrowse,
  onUpload,
  onOpenDetail,
  onDelete,
  t,
}: {
  cards: ExpertCard[];
  busy: boolean;
  query: string;
  teamMembersById: Map<string, TeamMemberCard[]>;
  onBrowse(): void;
  onUpload(): void;
  onOpenDetail(card: ExpertCard): void;
  onDelete(card: ExpertCard): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const l10n = useExpertL10n();
  if (cards.length === 0 && query.trim() === "") {
    return (
      <div className="nd-page-empty nd-connectors-empty">
        <div className="nd-connectors-empty-icon">
          <Icon name="users" size={28} />
        </div>
        <h2>{t("experts.emptyTitle")}</h2>
        <div className="nd-skills-empty-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBrowse}>
            {t("experts.browseMarket")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onUpload}>
            {t("experts.uploadExpert")}
          </button>
        </div>
      </div>
    );
  }

  if (cards.length === 0) {
    return <div className="nd-page-empty">{t("experts.noMatch")}</div>;
  }

  return (
    <div className="nd-skills-tile-grid nd-skills-tile-grid-installed">
      {cards.map((card) => {
        const isTeam = card.kind === "team";
        const members = teamMembersById.get(card.id) ?? [];
        return (
          <article key={card.id} className={`nd-skill-tile nd-skill-tile-installed${isTeam ? " nd-skill-tile-team" : ""}`}>
            <div className="nd-skill-tile-head">
              <button type="button" className="nd-skill-tile-brand nd-skill-tile-brand-btn" disabled={busy} onClick={() => onOpenDetail(card)}>
                {isTeam ? (
                  <TeamAvatarStrip members={members} />
                ) : (
                  <ExpertAvatarMark id={card.id} avatar={card.avatar} className="nd-skill-tile-icon" />
                )}
                <h3 className="nd-skill-tile-title">
                  {l10n(card.name, card.name_i18n)}
                  {isTeam ? <span className="nd-team-badge">{t("experts.kind.teams")}</span> : null}
                </h3>
              </button>
              <div className="nd-skill-tile-ops">
                {!card.pluginPrefix ? (
                  <button
                    type="button"
                    className="nd-skill-tile-add danger"
                    disabled={busy}
                    title={t("experts.delete")}
                    aria-label={t("experts.delete")}
                    onClick={() => onDelete(card)}
                  >
                    <Icon name="x" size={13} />
                  </button>
                ) : null}
              </div>
            </div>
            <TagRow tags={card.tags} l10n={l10n} />
          </article>
        );
      })}
    </div>
  );
}
