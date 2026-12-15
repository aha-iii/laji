// Skills hub: Cursor-style row market + install scope dialog + detail sheet.

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type {
  SkillCard,
  SkillHubSource,
  SkillListView,
  SkillMarketEntry,
  SkillMarketView,
  SkillScope,
} from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { sourceAbbr, sourceHue } from "../source-badge";
import type { MessageKey } from "../i18n";
import { CapabilityHubTabs } from "./CapabilityHubTabs";
import { confirmDialog } from "./confirmBus";
import { SkillDetailDialog } from "./SkillDetailDialog";
import { SkillEditorDialog, type SkillEditorMode } from "./SkillEditorDialog";
import { SkillInstallDialog } from "./SkillInstallDialog";
import { SkillSourcesDialog } from "./SkillSourcesDialog";

/** 侧栏可见的工作区；`skills` = 该空间已绑定的技能名（per-workspace defaultSkills）。 */
interface WorkspaceOption {
  path: string;
  name: string;
  skills?: string[];
}

interface Props {
  workspacePath: string | null;
  /** 侧栏可见的工作区（宠场空间已滤掉）；安装弹窗「自选」与「生效空间」的数据源。 */
  workspaces: ReadonlyArray<WorkspaceOption>;
  /** 改写某空间的技能绑定（落 workspace:setToolDefaults.defaultSkills）。 */
  onSetSkillBinding?(path: string, skills: string[]): void | Promise<void>;
  focusName?: string | null;
  onFocusHandled?(): void;
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
  onNavigate(route: "workshop" | "skills" | "connectors" | "experts"): void;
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

/** Bucket key for market rows shipped with the app (no SkillHub source name). */
const BUILTIN_SOURCE_KEY = "__builtin__";

function skillEntryFromCard(card: SkillCard): SkillMarketEntry {
  return {
    id: card.name,
    name: card.name,
    description: card.description,
    category: "",
    version: "",
    path: card.path,
    dir: "",
    catalog: "bundled",
    downloads: 0,
    rating: 0,
    homepage: "",
  };
}

export function SkillsView({ workspacePath, workspaces, onSetSkillBinding, focusName, onFocusHandled, onNotify, onNavigate, onComingSoon }: Props) {
  const t = useT();
  const [view, setView] = useState<View>("market");
  const [installed, setInstalled] = useState<SkillListView | null>(null);
  const [market, setMarket] = useState<SkillMarketView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  /** Selected SkillHub source bucket keys; null = everything (initial state). */
  const [sourceSel, setSourceSel] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  /** 已安装页的工作区筛选：工作区路径，或 "all"。 */
  const [spaceScope, setSpaceScope] = useState<string>("all");
  const [installTarget, setInstallTarget] = useState<SkillMarketEntry | null>(null);
  const [detailTarget, setDetailTarget] = useState<SkillMarketEntry | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** User-configured sources only — they are the facets the panel offers. */
  const [userSources, setUserSources] = useState<SkillHubSource[]>([]);
  /** Names of the built-in catalog source(s) — their rows fold into 官方. */
  const [officialNames, setOfficialNames] = useState<string[]>([]);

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

  const loadUserSources = useCallback(() => {
    void invoke("skills:sourcesList", {})
      .then((res) => {
        setUserSources(res.sources.filter((s) => !s.builtin));
        setOfficialNames(res.sources.filter((s) => s.builtin).map((s) => s.name));
      })
      .catch(() => {
        setUserSources([]);
        setOfficialNames([]);
      });
  }, []);

  useEffect(() => {
    loadUserSources();
  }, [loadUserSources, workspacePath]);

  /** Prefetch every catalog pack into the local cache so install/detail work offline. */
  const syncAllLocal = () => {
    setBusy(true);
    void invoke("skills:syncAll", {})
      .then((res) => {
        if (res.failed.length > 0) {
          onNotify(
            "error",
            t("skills.hub.syncAllPartial", { ok: String(res.ok), total: String(res.total) }) +
              ` ${res.failed[0]?.id ?? ""}: ${res.failed[0]?.error ?? ""}`,
          );
        } else {
          onNotify("info", t("skills.hub.syncAllDone", { ok: String(res.ok), total: String(res.total) }));
        }
        refresh();
      })
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    if (!focusName || installed === null || market === null) return;
    const fromMarket = market.skills.find((s) => s.name === focusName);
    if (fromMarket) {
      setDetailTarget(fromMarket);
      onFocusHandled?.();
      return;
    }
    const card = installed.skills.find((s) => s.name === focusName);
    if (card) {
      setDetailTarget(skillEntryFromCard(card));
      onFocusHandled?.();
    }
  }, [focusName, installed, market, onFocusHandled]);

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

  /** Official = bundled packs plus the built-in catalog: one facet, one row. */
  const sourceKeyOf = useCallback(
    (source: string | undefined) =>
      !source || officialNames.includes(source) ? BUILTIN_SOURCE_KEY : source,
    [officialNames],
  );

  /** Entries passing the source filter (category/search not applied yet). */
  const sourceFilteredMarket = useMemo(() => {
    if (sourceSel === null) return market?.skills ?? [];
    return (market?.skills ?? []).filter((s) => sourceSel.has(sourceKeyOf(s.source)));
  }, [market, sourceSel, sourceKeyOf]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of sourceFilteredMarket) set.add(s.category);
    return ["all", ...Array.from(set).sort()];
  }, [sourceFilteredMarket]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sourceFilteredMarket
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
  }, [sourceFilteredMarket, query, category]);

  /** Category tab counts reflect the source filter (but not the current category/search). */
  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sourceFilteredMarket) map.set(s.category, (map.get(s.category) ?? 0) + 1);
    return map;
  }, [sourceFilteredMarket]);

  /** Left-panel rows: 官方 (bundled + built-in catalog) first, then the sources
   *  the user added, in priority order. Both official catalogs fold into one
   *  row — nobody picks between "built-in" and the catalog it came from. */
  const sourceOptions = useMemo(() => {
    const statuses = market?.remote.sources ?? [];
    const counts = new Map<string, number>();
    for (const s of market?.skills ?? []) {
      const key = !s.source || officialNames.includes(s.source) ? BUILTIN_SOURCE_KEY : s.source;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [
      {
        key: BUILTIN_SOURCE_KEY,
        label: t("skills.market.official"),
        status: statuses.find((st) => officialNames.includes(st.name)) ?? null,
        count: counts.get(BUILTIN_SOURCE_KEY) ?? 0,
      },
      ...userSources.map((src) => ({
        key: src.name,
        label: src.name,
        status: statuses.find((st) => st.name === src.name) ?? null,
        count: counts.get(src.name) ?? 0,
      })),
    ];
  }, [market, userSources, officialNames, t]);

  const isAllSources = sourceSel === null;

  const toggleSource = (key: string) => {
    setSourceSel((prev) => {
      const next = new Set(prev ?? sourceOptions.map((o) => o.key));
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** "全部" row: clicking it always returns to the unfiltered list, so an
   *  emptied selection (every source toggled off) is never a dead end. */
  const showAllSources = () => setSourceSel(null);

  // A deleted or renamed source must not keep filtering the market invisibly:
  // drop selections that no longer exist and fall back to "全部" once empty.
  useEffect(() => {
    if (sourceSel === null) return;
    const live = new Set(sourceOptions.map((o) => o.key));
    const kept = [...sourceSel].filter((k) => live.has(k));
    if (kept.length === sourceSel.size) return;
    setSourceSel(kept.length === 0 ? null : new Set(kept));
  }, [sourceOptions, sourceSel]);

  // The installed tab is the user's own inventory: skills installed with global scope.
  // Workspace skills stay out of it — they belong to the repository that ships them and are
  // still offered by the composer picker, so the list never depends on which workspace is open.
  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    const scopeSkills = spaceScope === "all" ? null : (workspaces.find((w) => w.path === spaceScope)?.skills ?? []);
    return (installed?.skills ?? []).filter((s) => {
      if (s.scope !== "global") return false;
      if (scopeSkills !== null && !scopeSkills.includes(s.name)) return false;
      if (q === "") return true;
      return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    });
  }, [installed, query, spaceScope, workspaces]);

  const skillsInSpace = useCallback(
    (path: string) => workspaces.find((w) => w.path === path)?.skills ?? [],
    [workspaces],
  );

  /** 一个技能当前生效的空间（按侧栏顺序）。 */
  const boundSpaces = useCallback(
    (name: string) => workspaces.filter((w) => (w.skills ?? []).includes(name)),
    [workspaces],
  );

  const setBindingIn = useCallback(
    (name: string, path: string, on: boolean) => {
      const cur = skillsInSpace(path);
      const next = on ? (cur.includes(name) ? cur : [...cur, name]) : cur.filter((n) => n !== name);
      void onSetSkillBinding?.(path, next);
    },
    [onSetSkillBinding, skillsInSpace],
  );

  /** 全部生效 / 全部取消：逐空间串行写，并发回包会把 state 互相覆盖回去。 */
  const setBindingEverywhere = useCallback(
    async (name: string, on: boolean) => {
      for (const w of workspaces) {
        const cur = w.skills ?? [];
        if (cur.includes(name) === on) continue;
        await onSetSkillBinding?.(w.path, on ? [...cur, name] : cur.filter((n) => n !== name));
      }
    },
    [onSetSkillBinding, workspaces],
  );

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
      // 「全部工作区」也显式传清单：渲染层的空间树（含孤儿空间）才是权威，
      // 主进程侧不再自己算（旧逻辑只遍历 recentWorkspaces，孤儿空间会漏绑）。
      await invoke("skills:install", {
        id,
        scope: "global",
        workspaces: picked ?? workspaces.map((w) => w.path),
      });
      onNotify("info", t("skills.market.installed", { name: id }));
      setInstallTarget(null);
      setDetailTarget(null);
    });
  };

  const uninstallScope = async (name: string, scope: SkillScope) => {
    const ok = await confirmDialog({
      title: t("skills.uninstall.title"),
      message: t("skills.detail.uninstallConfirm", { name }),
      confirmLabel: t("skills.uninstall.title"),
      danger: true,
    });
    if (!ok) return;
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
    void (async () => {
      try {
        await invoke("skills:toggle", { name: card.name, scope: card.scope, enabled });
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        refresh();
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
      onNotify("info", t("skills.saved"), { archive: false });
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

  /** Export the standard skill packs as a .zip the user unpacks, edits and uploads. */
  const downloadTemplate = () => {
    setAddMenuOpen(false);
    void (async () => {
      try {
        const res = await invoke("skills:downloadTemplate", {});
        // null = this build ships no template dir; {canceled} = the user dismissed the dialog.
        if (!res) {
          onNotify("error", t("skills.hub.templateMissing"));
          return;
        }
        if ("canceled" in res) return;
        onNotify("info", `${t("skills.hub.templateSaved")} ${res.file}`);
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      }
    })();
  };

  const deleteSkill = async (card: SkillCard) => {
    const ok = await confirmDialog({
      title: t("skills.remove.title"),
      message: t("skills.remove.confirm", { name: card.name }),
      confirmLabel: t("common.remove"),
      danger: true,
    });
    if (!ok) return;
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

  const installedCount = installed?.skills.filter((s) => s.scope === "global").length ?? 0;

  /** 顶部筛选里的空间计数：该空间绑定了几多个已装技能（不受搜索影响）。 */
  const installedInSpace = (path: string) => {
    const bound = skillsInSpace(path);
    return (installed?.skills ?? []).filter((s) => s.scope === "global" && bound.includes(s.name)).length;
  };

  const scopeBar =
    installedCount === 0 ? null : (
      <div className="nd-skill-space-bar">
        <span className="nd-skill-space-bar-cap">{t("skills.scope.label")}</span>
        <div className="nd-skill-space-filters" role="tablist" aria-label={t("skills.scope.label")}>
          <button
            type="button"
            role="tab"
            aria-selected={spaceScope === "all"}
            className={`nd-skill-space-fchip${spaceScope === "all" ? " on" : ""}`}
            onClick={() => setSpaceScope("all")}
          >
            {t("skills.filter.all")}
            <span className="nd-skill-space-fcount">{installedCount}</span>
          </button>
          {workspaces.map((w) => (
            <button
              key={w.path}
              type="button"
              role="tab"
              aria-selected={spaceScope === w.path}
              className={`nd-skill-space-fchip${spaceScope === w.path ? " on" : ""}`}
              title={w.path}
              onClick={() => setSpaceScope(spaceScope === w.path ? "all" : w.path)}
            >
              <span
                className="nd-skill-space-dot"
                style={{ ["--space-h" as string]: `${avatarHue(w.path)}` }}
                aria-hidden
              />
              {w.name}
              <span className="nd-skill-space-fcount">{installedInSpace(w.path)}</span>
            </button>
          ))}
        </div>
        <span className="nd-skill-space-count">
          {t("skills.installed.count", { count: filteredInstalled.length })}
        </span>
      </div>
    );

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
          if (tab !== "skills") onNavigate(tab);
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
              className="btn btn-ghost btn-sm"
              disabled={busy}
              title={t("skills.addSkill")}
              aria-label={t("skills.addSkill")}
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
                <button type="button" disabled={busy} onClick={() => uploadSkill("global")}>
                  <Icon name="upload" size={13} />
                  {t("skills.upload")}
                </button>
                <button type="button" disabled={busy} onClick={downloadTemplate}>
                  <Icon name="download" size={13} />
                  {t("skills.hub.template")}
                </button>
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            title={t("skills.hub.syncAllMenu")}
            onClick={syncAllLocal}
          >
            <Icon name="download" size={14} />
          </button>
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
        <>
          {scopeBar}
          <InstalledSection
            cards={filteredInstalled}
            busy={busy}
            spaceScope={spaceScope}
            spaces={workspaces}
            boundSpaces={boundSpaces}
            onBrowse={() => setView("market")}
            onAdd={() => openAdd("global")}
            onToggle={toggle}
            onToggleSpace={(card, path, on) => setBindingIn(card.name, path, on)}
            onSetEverywhere={(card, on) => void setBindingEverywhere(card.name, on)}
            onEdit={(c) => void openEdit(c)}
            onRemove={deleteSkill}
            t={t}
          />
        </>
      ) : (
        <>
        <div className="nd-skills-market-layout">
          {/* Same visual language as 创意工坊's source panel (one shared CSS block),
              so the two markets filter identically. */}
          <aside className="nd-workshop-srcpanel" aria-label={t("skills.market.srcFilter")}>
            <h3 className="nd-workshop-srcpanel-title">{t("skills.market.srcFilter")}</h3>
            <button
              type="button"
              className={`nd-workshop-srcrow${isAllSources ? " on" : ""}`}
              aria-pressed={isAllSources}
              onClick={showAllSources}
            >
              <svg className="nd-workshop-srcall" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
                <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
                <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
                <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
              </svg>
              <span className="nd-workshop-srclabel">{t("skills.filter.all")}</span>
              <span className="nd-workshop-srccount">{market?.skills.length ?? 0}</span>
            </button>
            {sourceOptions.map((opt) => {
              const failed = Boolean(opt.status && !opt.status.ok && !opt.status.fromCache);
              const cached = Boolean(opt.status?.fromCache);
              const hint = opt.status
                ? failed
                  ? `${t("skills.market.srcFailed")}: ${opt.status.error ?? ""}`
                  : cached
                    ? `${opt.status.skillCount} · ${t("skills.market.srcCached")}`
                    : `${opt.status.url} · ${opt.status.skillCount}`
                : t("skills.market.officialHint");
              const on = !isAllSources && Boolean(sourceSel?.has(opt.key));
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`nd-workshop-srcrow${on ? " on" : ""}${opt.count === 0 ? " zero" : ""}`}
                  aria-pressed={isAllSources || on}
                  title={hint}
                  onClick={() => toggleSource(opt.key)}
                >
                  <span
                    className="nd-workshop-srcsq"
                    style={{ ["--src-h" as string]: `${sourceHue(opt.key)}` }}
                    aria-hidden
                  >
                    {sourceAbbr(opt.label)}
                  </span>
                  <span className="nd-workshop-srclabel">{opt.label}</span>
                  {failed ? <span className="nd-workshop-srcwarn" aria-hidden /> : null}
                  <span className="nd-workshop-srccount">{opt.count}</span>
                </button>
              );
            })}
            <div className="nd-workshop-srcfoot">
              <button
                type="button"
                className="nd-workshop-srclink"
                disabled={busy}
                onClick={() => setSourcesOpen(true)}
              >
                <Icon name="layers" size={13} />
                {t("skills.sources.manage")}
              </button>
            </div>
          </aside>

          <div className="nd-skills-market-main">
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
                  <span className="nd-skills-category-count">{c === "all" ? sourceFilteredMarket.length : (categoryCounts.get(c) ?? 0)}</span>
                </button>
              ))}
            </div>

            {filteredMarket.length === 0 ? (
              <div className="nd-page-empty nd-skills-market-empty">
                <p>{(market?.skills.length ?? 0) === 0 ? t("skills.market.empty") : t("skills.noMatch")}</p>
              </div>
            ) : (
              <div className="nd-skills-tile-grid">
                {filteredMarket.map((entry) => (
                  <MarketSkillCard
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
            )}
          </div>
        </div>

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
          busy={busy}
          onClose={() => {
            if (!busy) setDetailTarget(null);
          }}
        />
      ) : null}

      {sourcesOpen ? (
        <SkillSourcesDialog
          busy={busy}
          statuses={market?.remote.sources ?? []}
          onClose={() => setSourcesOpen(false)}
          onSaved={() => {
            loadUserSources();
            refresh(true);
          }}
          onRetry={() => refresh(true)}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}

/** Featured lane card — the compact tile kept from the old market grid. */
function MarketSkillCard({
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
          <div className="nd-skill-tile-naming">
            <h3 className="nd-skill-tile-title">{displayTitle(entry.name)}</h3>
            {/* 来源 · 分类 · 版本 — tells the user where a skill comes from without opening the sheet. */}
            {entry.source || entry.publisher || entry.category || entry.version ? (
              <p className="nd-skill-tile-meta">
                {[
                  entry.source,
                  entry.publisher,
                  entry.category ? t(`skills.category.${entry.category}` as MessageKey) : "",
                  entry.version ? `v${entry.version}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null}
          </div>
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
  spaceScope,
  spaces,
  boundSpaces,
  onBrowse,
  onAdd,
  onToggle,
  onToggleSpace,
  onSetEverywhere,
  onEdit,
  onRemove,
  t,
}: {
  cards: SkillCard[];
  busy: boolean;
  /** 顶部选中的空间路径；"all" = 全部视图（此时卡片上没有开关）。 */
  spaceScope: string;
  spaces: ReadonlyArray<WorkspaceOption>;
  boundSpaces(name: string): Array<{ path: string; name: string }>;
  onBrowse(): void;
  onAdd(): void;
  onToggle(card: SkillCard, enabled: boolean): void;
  onToggleSpace(card: SkillCard, path: string, on: boolean): void;
  onSetEverywhere(card: SkillCard, on: boolean): void;
  onEdit(card: SkillCard): void;
  onRemove(card: SkillCard): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const scopedPath = spaceScope === "all" ? null : spaceScope;
  const scopeName = scopedPath === null ? null : (spaces.find((w) => w.path === scopedPath)?.name ?? null);
  const sourceLabel = (card: SkillCard): MessageKey => {
    switch (card.source) {
      case "market":
        return "skills.source.market";
      case "workspace":
        return "skills.source.workspace";
      case "expert":
        return "skills.source.expert";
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
        const bound = boundSpaces(card.name);
        const boundHere = scopedPath !== null && bound.some((b) => b.path === scopedPath);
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
                {scopedPath !== null ? (
                  <label className="nd-switch sm" title={t("skills.scope.toggleIn", { name: scopeName ?? "" })}>
                    <input
                      type="checkbox"
                      checked={boundHere}
                      aria-label={t("skills.scope.toggleIn", { name: scopeName ?? "" })}
                      onChange={(e) => onToggleSpace(card, scopedPath, e.target.checked)}
                    />
                    <span className="nd-switch-track" />
                  </label>
                ) : null}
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
              {card.enabled ? null : <span className="nd-skill-tile-tag warn">{t("skills.scope.disabled")}</span>}
            </div>
            <SkillSpaceScope
              scopedPath={scopedPath}
              spaces={spaces}
              bound={bound}
              canEnable={!card.enabled}
              onToggle={(path, on) => onToggleSpace(card, path, on)}
              onSetEverywhere={(on) => onSetEverywhere(card, on)}
              onEnableSkill={() => onToggle(card, true)}
              t={t}
            />
          </article>
        );
      })}
    </div>
  );
}

/**
 * 一张已装技能卡片的「生效空间」行：胶囊 + 管理弹层。
 * 胶囊始终显示完整绑定清单（含当前空间，否则空间视图下只绑当前空间的行会全空）。
 */
function SkillSpaceScope({
  scopedPath,
  spaces,
  bound,
  canEnable,
  onToggle,
  onSetEverywhere,
  onEnableSkill,
  t,
}: {
  scopedPath: string | null;
  spaces: ReadonlyArray<WorkspaceOption>;
  bound: Array<{ path: string; name: string }>;
  canEnable: boolean;
  onToggle(path: string, on: boolean): void;
  onSetEverywhere(on: boolean): void;
  onEnableSkill(): void;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [q, setQ] = useState("");

  const MAX = 3;
  const shown = expanded ? bound : bound.slice(0, MAX);
  const rest = bound.length - shown.length;
  const isBound = (path: string) => bound.some((b) => b.path === path);
  const picked = bound.length;
  const filtered = spaces.filter((w) => {
    // 只按名字搜：路径里含关键词的空间太多（如 ~/workspace/aha/*），按路径搜会把不相干的空间全拉出来。
    const s = q.trim().toLowerCase();
    return s === "" || w.name.toLowerCase().includes(s);
  });

  return (
    <div className="nd-skill-scope">
      <span className="nd-skill-scope-cap">{t("skills.scope.label")}</span>
      <div className="nd-skill-scope-chips">
        {shown.map((b) => (
          <span key={b.path} className="nd-skill-scope-chip" title={b.path}>
            <span
              className="nd-skill-space-dot"
              style={{ ["--space-h" as string]: `${avatarHue(b.path)}` }}
              aria-hidden
            />
            {b.name}
          </span>
        ))}
        {rest > 0 ? (
          <button
            type="button"
            className="nd-skill-scope-more"
            onClick={() => setExpanded(true)}
            title={bound.map((b) => b.name).join("、")}
          >
            +{rest}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        className="nd-skill-scope-manage"
        onClick={() => {
          setQ("");
          setOpen(true);
        }}
      >
        {t("skills.scope.manage")}
      </button>

      {open ? (
        <div className="nd-skill-space-dialog-backdrop" role="presentation" onClick={() => setOpen(false)}>
          <div
            className="nd-skill-space-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t("skills.scope.title")}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="nd-skill-space-dialog-head">
              <span className="nd-skill-space-dialog-title">{t("skills.scope.title")}</span>
              <span className="nd-skill-space-dialog-count">
                {t("skills.scope.picked", { picked, all: spaces.length })}
              </span>
              <button
                type="button"
                className="nd-skill-space-dialog-close"
                aria-label={t("common.close")}
                onClick={() => setOpen(false)}
              >
                ×
              </button>
            </div>
            {spaces.length > 6 ? (
              <input
                className="nd-skill-space-dialog-search"
                value={q}
                placeholder={t("skills.scope.search")}
                onChange={(e) => setQ(e.target.value)}
              />
            ) : null}
            <div className="nd-skill-space-dialog-list">
              {filtered.length === 0 ? (
                <div className="nd-skill-space-dialog-empty">{t("skills.scope.noMatch")}</div>
              ) : (
                filtered.map((w) => (
                <label key={w.path} className="nd-skill-space-dialog-row">
                  <input
                    type="checkbox"
                    checked={isBound(w.path)}
                    onChange={(e) => onToggle(w.path, e.target.checked)}
                  />
                  <span className="nd-skill-space-dialog-check" aria-hidden />
                  <span
                    className="nd-skill-space-dot"
                    style={{ ["--space-h" as string]: `${avatarHue(w.path)}` }}
                    aria-hidden
                  />
                  <span className="nd-skill-space-dialog-main">
                    <span className="nd-skill-space-dialog-name">
                      {w.name}
                      {scopedPath === w.path ? (
                        <span className="nd-skill-space-dialog-cur">{t("skills.scope.current")}</span>
                      ) : null}
                    </span>
                    <span className="nd-skill-space-dialog-path" title={w.path}>
                      {w.path}
                    </span>
                  </span>
                </label>
                ))
              )}
            </div>
            <div className="nd-skill-space-dialog-foot">
              {canEnable ? (
                <button
                  type="button"
                  className="nd-skill-space-dialog-act"
                  onClick={() => {
                    onEnableSkill();
                    setOpen(false);
                  }}
                >
                  {t("skills.scope.enable")}
                </button>
              ) : null}
              <span className="nd-skill-space-dialog-spacer" />
              <button
                type="button"
                className="nd-skill-space-dialog-act is-primary"
                onClick={() => onSetEverywhere(true)}
              >
                {t("skills.scope.all")}
              </button>
              <button type="button" className="nd-skill-space-dialog-act" onClick={() => onSetEverywhere(false)}>
                {t("skills.scope.clear")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
