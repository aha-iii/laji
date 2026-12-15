// Skills hub: Cursor-style row market + install scope dialog + detail sheet.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillCard, SkillListView, SkillMarketEntry, SkillMarketView, SkillScope } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { CapabilityHubTabs } from "./CapabilityHubTabs";
import { SkillDetailDialog } from "./SkillDetailDialog";
import { SkillEditorDialog, type SkillEditorMode } from "./SkillEditorDialog";
import { SkillInstallDialog } from "./SkillInstallDialog";

interface Props {
  workspacePath: string | null;
  /** Sidebar-visible workspaces; data source for the install dialog's "pick" list. */
  workspaces: ReadonlyArray<{ path: string; name: string }>;
  onNotify(level: "info" | "error", message: string): void;
  onNavigate(route: "workshop" | "skills" | "connectors"): void;
  onComingSoon(feature: string): void;
}

type View = "market" | "installed";

interface EditorState {
  mode: SkillEditorMode;
  scope: SkillScope;
  name?: string;
  initialText?: string;
}

interface InstallState {
  global: boolean;
  workspace: boolean;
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

function displayTitle(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

export function SkillsView({ workspacePath, workspaces, onNotify, onNavigate, onComingSoon }: Props) {
  const t = useT();
  const [view, setView] = useState<View>("market");
  const [installed, setInstalled] = useState<SkillListView | null>(null);
  const [market, setMarket] = useState<SkillMarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  const [installTarget, setInstallTarget] = useState<SkillMarketEntry | null>(null);
  const [detailTarget, setDetailTarget] = useState<SkillMarketEntry | null>(null);

  const refresh = useCallback((force = false) => {
    setError(null);
    Promise.all([invoke("skills:list", {}), invoke("skills:market", { refresh: force })]).then(
      ([list, mkt]) => {
        setInstalled(list);
        setMarket(mkt);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh, workspacePath]);

  useEffect(() => {
    if (!addMenuOpen) return;
    const close = () => setAddMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [addMenuOpen]);

  const installStateByName = useMemo(() => {
    const map = new Map<string, InstallState>();
    for (const s of installed?.skills ?? []) {
      const cur = map.get(s.name) ?? { global: false, workspace: false };
      if (s.scope === "global") cur.global = true;
      else cur.workspace = true;
      map.set(s.name, cur);
    }
    return map;
  }, [installed]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of market?.skills ?? []) set.add(s.category);
    return ["all", ...Array.from(set).sort()];
  }, [market]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (market?.skills ?? [])
      .filter((s) => {
        if (category !== "all" && s.category !== category) return false;
        if (q === "") return true;
        const pub = s.publisher?.toLowerCase() ?? "";
        return (
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          pub.includes(q)
        );
      })
      .sort((a, b) => {
        if (a.featured !== b.featured) return a.featured ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [market, query, category]);

  const groupedMarket = useMemo(() => {
    if (category !== "all") {
      return new Map([["", filteredMarket]]);
    }
    const map = new Map<string, SkillMarketEntry[]>();
    for (const entry of filteredMarket) {
      const list = map.get(entry.category) ?? [];
      list.push(entry);
      map.set(entry.category, list);
    }
    return map;
  }, [filteredMarket, category]);

  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (installed?.skills ?? []).filter((s) => {
      if (q === "") return true;
      return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    });
  }, [installed, query]);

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

  const install = (id: string, picked: string[] | null) => {
    void runAction(async () => {
      await invoke("skills:install", { id, scope: "global", workspaces: picked ?? undefined });
      onNotify("info", t("skills.market.installed", { name: id }));
      setInstallTarget(null);
      setDetailTarget(null);
    });
  };

  const uninstallScope = (name: string, scope: SkillScope) => {
    const label = scope === "global" ? t("skills.detail.uninstallGlobal") : t("skills.detail.uninstallWorkspace");
    if (!window.confirm(`${label} — ${name}?`)) return;
    void runAction(async () => {
      if (scope === "global") {
        await invoke("skills:uninstall", { name });
      } else {
        await invoke("skills:delete", { name, scope });
      }
      onNotify("info", t("skills.removed", { name }));
      setDetailTarget(null);
    });
  };

  const toggle = (card: SkillCard, enabled: boolean) => {
    const key = `${card.scope}:${card.name}`;
    setToggling(key);
    void (async () => {
      try {
        await invoke("skills:toggle", { name: card.name, scope: card.scope, enabled });
        refresh();
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
        refresh();
      } finally {
        setToggling((cur) => (cur === key ? null : cur));
      }
    })();
  };

  const openEdit = async (card: SkillCard) => {
    setBusy(true);
    try {
      const text = await invoke("skills:read", { name: card.name, scope: card.scope });
      setEditor({ mode: "edit", scope: card.scope, name: card.name, initialText: text });
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveEditor = (text: string, scope: SkillScope, previousName?: string) => {
    void runAction(async () => {
      await invoke("skills:save", { text, scope, previousName });
      onNotify("info", t("skills.saved"));
      setEditor(null);
    });
  };

  const uploadSkill = (scope: SkillScope) => {
    setAddMenuOpen(false);
    void (async () => {
      try {
        const picked = await invoke("skills:pickUpload", {});
        if (!picked) return;
        setBusy(true);
        await invoke("skills:upload", { sourcePath: picked, scope });
        onNotify("info", t("skills.uploaded"));
        refresh();
        setView("installed");
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    })();
  };

  const deleteSkill = (card: SkillCard) => {
    if (!window.confirm(t("skills.remove.confirm", { name: card.name }))) return;
    void runAction(async () => {
      if (card.scope === "global" && card.source === "market") {
        await invoke("skills:uninstall", { name: card.name });
      } else {
        await invoke("skills:delete", { name: card.name, scope: card.scope });
      }
      onNotify("info", t("skills.removed", { name: card.name }));
    });
  };

  const openAdd = (scope: SkillScope) => {
    setAddMenuOpen(false);
    setEditor({ mode: "add", scope });
  };

  const installedCount = installed?.skills.length ?? 0;

  const getInstallState = (name: string): InstallState => installStateByName.get(name) ?? { global: false, workspace: false };

  const openGetFlow = (entry: SkillMarketEntry) => {
    const state = getInstallState(entry.name);
    if (state.global && (!workspacePath || state.workspace)) {
      setDetailTarget(entry);
      return;
    }
    setInstallTarget(entry);
  };

  return (
    <div className="nd-page nd-skills-hub">
      <CapabilityHubTabs
        active="skills"
        onSelect={(tab) => {
          if (tab === "connectors") onNavigate("connectors");
          if (tab === "workshop") onNavigate("workshop");
        }}
      />

      <div className="nd-skills-hub-top">
        <div className="nd-cap-hub-search nd-skills-hub-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder={t("skills.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("skills.search")}
          />
        </div>
        <div className="nd-segmented nd-cap-hub-segment" role="tablist" aria-label={t("skills.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={view === "market"}
            className={view === "market" ? "active" : ""}
            onClick={() => setView("market")}
          >
            {t("skills.tab.market")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "installed"}
            className={view === "installed" ? "active" : ""}
            onClick={() => setView("installed")}
          >
            {t("skills.tab.installed")}
            <span className="nd-cap-hub-badge">{installedCount}</span>
          </button>
        </div>
        <div className="nd-skills-hub-top-actions">
          <div className="nd-skills-add-wrap">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                setAddMenuOpen((v) => !v);
              }}
            >
              <Icon name="plus" size={12} />
              {t("skills.addSkill")}
            </button>
            {addMenuOpen ? (
              <div className="nd-skills-add-menu" onClick={(e) => e.stopPropagation()}>
                <button type="button" disabled={busy} onClick={() => openAdd(workspacePath ? "workspace" : "global")}>
                  {t("skills.add")}
                </button>
                <button type="button" disabled={busy} onClick={() => uploadSkill(workspacePath ? "workspace" : "global")}>
                  {t("skills.upload")}
                </button>
              </div>
            ) : null}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("skills.hub.refresh")} onClick={() => refresh(true)}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </div>

      {error !== null ? (
        <div className="nd-page-empty error-text">{error}</div>
      ) : installed === null || market === null ? (
        <div className="nd-page-empty">{t("settings.mcp.loading")}</div>
      ) : view === "installed" ? (
        <InstalledSection
          cards={filteredInstalled}
          busy={busy}
          toggling={toggling}
          onBrowse={() => setView("market")}
          onAdd={() => openAdd(workspacePath ? "workspace" : "global")}
          onToggle={toggle}
          onEdit={(c) => void openEdit(c)}
          onRemove={deleteSkill}
          t={t}
        />
      ) : (
        <>
          <div className="nd-skills-category-scroll" role="tablist" aria-label={t("skills.filter.categories")}>
            {categories.map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={category === c}
                className={`nd-skills-category-tab ${category === c ? "active" : ""}`}
                onClick={() => setCategory(c)}
              >
                {c === "all" ? t("skills.filter.all") : t(`skills.category.${c}` as MessageKey)}
              </button>
            ))}
          </div>

          {filteredMarket.length === 0 ? (
            <div className="nd-page-empty nd-skills-market-empty">
              <p>{(market?.skills.length ?? 0) === 0 ? t("skills.market.empty") : t("skills.noMatch")}</p>
            </div>
          ) : (
            <div className="nd-skills-market-sections">
              {Array.from(groupedMarket.entries()).map(([cat, entries]) => (
                <section key={cat || "flat"} className="nd-skills-market-section">
                  {cat ? (
                    <h2 className="nd-skills-market-section-title">{t(`skills.category.${cat}` as MessageKey)}</h2>
                  ) : null}
                  <div className="nd-skills-tile-grid">
                    {entries.map((entry) => (
                      <MarketSkillRow
                        key={entry.id}
                        entry={entry}
                        installState={getInstallState(entry.name)}
                        busy={busy}
                        onOpen={() => setDetailTarget(entry)}
                        onGet={() => openGetFlow(entry)}
                        t={t}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}

          <footer className="nd-skills-market-foot">
            <button
              type="button"
              className="nd-skills-hub-link"
              onClick={() => void invoke("shell:openExternal", { url: "https://github.com/laji/skills" })}
            >
              {t("skills.market.home")}
              <span className="nd-skills-ext" aria-hidden>
                ↗
              </span>
            </button>
          </footer>
        </>
      )}

      {editor !== null ? (
        <SkillEditorDialog
          mode={editor.mode}
          scope={editor.scope}
          name={editor.name}
          initialText={editor.initialText}
          busy={busy}
          onClose={() => {
            if (!busy) setEditor(null);
          }}
          onSave={saveEditor}
        />
      ) : null}

      {installTarget !== null ? (
        <SkillInstallDialog
          entry={installTarget}
          workspaces={workspaces}
          busy={busy}
          onClose={() => {
            if (!busy) setInstallTarget(null);
          }}
          onInstall={(picked) => install(installTarget.id, picked)}
        />
      ) : null}

      {detailTarget !== null ? (
        <SkillDetailDialog
          entry={detailTarget}
          installState={getInstallState(detailTarget.name)}
          workspacePath={workspacePath}
          busy={busy}
          onClose={() => {
            if (!busy) setDetailTarget(null);
          }}
          onGet={() => openGetFlow(detailTarget)}
          onUninstall={(scope) => uninstallScope(detailTarget.name, scope)}
        />
      ) : null}
    </div>
  );
}

function MarketSkillRow({
  entry,
  installState,
  busy,
  onOpen,
  onGet,
  t,
}: {
  entry: SkillMarketEntry;
  installState: InstallState;
  busy: boolean;
  onOpen(): void;
  onGet(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const installedAny = installState.global || installState.workspace;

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
          <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(entry.name)}` }}>
            {skillIconLetter(entry.name)}
          </div>
          <h3 className="nd-skill-tile-title">{displayTitle(entry.name)}</h3>
        </div>
        <button
          type="button"
          className={`nd-skill-tile-add${installedAny ? " done" : ""}`}
          disabled={busy}
          title={installedAny ? t("skills.market.alreadyInstalled") : t("skills.market.get")}
          aria-label={installedAny ? t("skills.market.alreadyInstalled") : t("skills.market.get")}
          onClick={(e) => {
            e.stopPropagation();
            if (installedAny) onOpen();
            else onGet();
          }}
        >
          {installedAny ? <Icon name="check" size={13} /> : <Icon name="plus" size={13} />}
        </button>
      </div>
      <p className="nd-skill-tile-desc">{entry.description}</p>
      {entry.featured || entry.publisher ? (
        <div className="nd-skill-tile-foot">
          {entry.publisher ? <span className="nd-skill-tile-tag">{entry.publisher}</span> : null}
          {entry.featured ? <span className="nd-skill-tile-tag featured">{t("skills.featured")}</span> : null}
        </div>
      ) : null}
    </article>
  );
}

function InstalledSection({
  cards,
  busy,
  toggling,
  onBrowse,
  onAdd,
  onToggle,
  onEdit,
  onRemove,
  t,
}: {
  cards: SkillCard[];
  busy: boolean;
  toggling: string | null;
  onBrowse(): void;
  onAdd(): void;
  onToggle(card: SkillCard, enabled: boolean): void;
  onEdit(card: SkillCard): void;
  onRemove(card: SkillCard): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const sourceLabel = (card: SkillCard): MessageKey => {
    switch (card.source) {
      case "market":
        return "skills.source.market";
      case "workspace":
        return "skills.source.workspace";
      default:
        return "skills.source.custom";
    }
  };

  if (cards.length === 0) {
    return (
      <div className="nd-page-empty nd-connectors-empty">
        <div className="nd-connectors-empty-icon">
          <Icon name="history" size={28} />
        </div>
        <h2>{t("skills.installed.emptyTitle")}</h2>
        <p>{t("skills.installed.empty")}</p>
        <div className="nd-skills-empty-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBrowse}>
            {t("skills.browseMarket")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onAdd}>
            {t("skills.addFirst")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nd-skills-tile-grid nd-skills-tile-grid-installed">
      {cards.map((card) => {
        const key = `${card.scope}:${card.name}`;
        return (
          <article key={key} className={`nd-skill-tile nd-skill-tile-installed${card.enabled ? "" : " disabled"}`}>
            <div className="nd-skill-tile-head">
              <button type="button" className="nd-skill-tile-brand nd-skill-tile-brand-btn" disabled={busy} onClick={() => onEdit(card)}>
                <div className="nd-skill-tile-icon" style={{ ["--skill-h" as string]: `${avatarHue(card.name)}` }}>
                  {skillIconLetter(card.name)}
                </div>
                <h3 className="nd-skill-tile-title">{displayTitle(card.name)}</h3>
              </button>
              <div className="nd-skill-tile-ops">
                <label className={`nd-switch sm ${toggling === key ? "pending" : ""}`} title={t("skills.toggle")}>
                  <input
                    type="checkbox"
                    checked={card.enabled}
                    disabled={toggling === key}
                    aria-label={t("skills.toggle")}
                    onChange={(e) => onToggle(card, e.target.checked)}
                  />
                  <span className="nd-switch-track" />
                </label>
                <button
                  type="button"
                  className="nd-skill-tile-add danger"
                  disabled={busy}
                  title={t("skills.action.remove")}
                  aria-label={t("skills.action.remove")}
                  onClick={() => onRemove(card)}
                >
                  <Icon name="x" size={13} />
                </button>
              </div>
            </div>
            <p className="nd-skill-tile-desc">{card.description}</p>
            <div className="nd-skill-tile-foot">
              <span className="nd-skill-tile-tag">{t(sourceLabel(card))}</span>
            </div>
          </article>
        );
      })}
    </div>
  );
}
