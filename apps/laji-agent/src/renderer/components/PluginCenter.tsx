// 插件中心：活动栏最底部那颗插头按钮点开的大弹框。左列 = 已装插件（一个插件一行），
// 右侧 = 这个插件带来了什么 + 它自己的设置入口。
//
// 左列列的是**所有已装插件**：没交出 entry 的（工具包、皮肤包、纯服务端插件）也要能
// 在这里看到自己带来了什么，否则用户只能回创意工坊翻。没面板的插件右栏显示信息卡。
//
// 为什么不是常驻小托盘：插件入口随安装量涨，常驻一列会把右缘竖条撑长；收成一格按钮
// 之后位置固定，点开才有内容。为什么不嵌在活动栏里：活动栏能被 ✕ 收起、能撕离成胶囊，
// 弹框挂窗口层才不会跟着消失。
//
// 2026-11-08 UI 优化（对应原型 .workbuddy/scratch/laji-plugin-center-prototype.html）：
// 左列加搜索 / 状态筛选 / 启用分组 / 两行信息；右栏改头卡（状态徽章、启停开关、设置、
// 更多）+ 描述卡 + 统计 + 概览/贡献切换。统计条不显示「当前状态」——开关与徽章已经说了。
// 更新状态之类原型里的演示数据没有真实来源，这里一律不编。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { invoke } from "../bridge";
import { KIND_META, KIND_ORDER } from "../plugin-kinds";
import type { PluginCard, PluginContributionItem } from "../../shared/desktop-messages";
import { openPluginEntry, usePluginEntries } from "../plugin-entries";
import type { PluginEntry } from "../plugin-entries";
import { PluginContributionGroups, PluginContributionSheet } from "./PluginContributionSheet";
import { reloadVisualPlugins } from "../visual-plugins";

interface Props {
  open: boolean;
  onClose(): void;
  /** 弹框左下的 ⚙：去创意工坊「已安装」。 */
  onManage(): void;
}

/** 左列一行：已装插件（可能带一个入口），或只有入口没有安装记录的残留条目。 */
interface Row {
  key: string;
  name: string;
  icon: IconName;
  badge: number;
  entry: PluginEntry | null;
  card: PluginCard | null;
  /** 头行副标题：`<id> · v<版本>`。 */
  meta: string;
  enabled: boolean;
}

type Filter = "all" | "on" | "off";
type Sub = "overview" | "contrib";

/** 同一个插件在不同列表里颜色稳定，不引入额外配色表。 */
function hueOf(id: string): number {
  // FNV-1a：id 只差一两位也要给出明显不同的色相，否则同一批插件图标全挤在一个色系。
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 360;
}

function buildRows(installed: PluginCard[], entries: PluginEntry[]): Row[] {
  const rows: Row[] = [];
  const claimed = new Set<string>();
  for (const card of installed) {
    const mine = entries.filter((entry) => entry.ownerId === card.id);
    const meta = `${card.id} · v${card.version}`;
    if (mine.length === 0) {
      rows.push({
        key: card.id, name: card.name, icon: "plug", badge: 0,
        entry: null, card, meta, enabled: card.enabled,
      });
      continue;
    }
    for (const entry of mine) {
      claimed.add(entry.key);
      rows.push({
        key: entry.key,
        name: entry.label === "" ? card.name : entry.label,
        icon: entry.icon as IconName,
        badge: entry.badge,
        entry,
        card,
        meta,
        enabled: card.enabled,
      });
    }
  }
  // 入口还在、插件记录没了（卸载中途失败）：留着，否则用户没法关掉它的面板。
  for (const entry of entries) {
    if (claimed.has(entry.key)) continue;
    rows.push({
      key: entry.key,
      name: entry.label,
      icon: entry.icon as IconName,
      badge: entry.badge,
      entry,
      card: null,
      meta: entry.ownerId,
      enabled: true,
    });
  }
  return rows;
}

export function PluginCenter(props: Props) {
  const t = useT();
  const entries = usePluginEntries();
  const { open, onClose } = props;
  const [installed, setInstalled] = useState<PluginCard[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sub, setSub] = useState<Sub>("overview");
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<PluginContributionItem | null>(null);
  const card = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(
    () =>
      invoke("plugins:list", {}).then(
        (view) => setInstalled(view.plugins ?? []),
        () => {
          /* 读不到就只显示交出入口的那些 */
        },
      ),
    [],
  );

  // 每次打开重读一遍：装/卸插件都会改动这份清单。
  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  const rows = buildRows(installed, entries);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (filter === "on" && !row.enabled) return false;
      if (filter === "off" && row.enabled) return false;
      if (!q) return true;
      const hay = `${row.name} ${row.meta} ${row.card?.description ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rows, query, filter]);
  const active = visible.find((row) => row.key === picked) ?? visible[0] ?? null;
  const activeCard = active?.card ?? null;
  const activeItems = activeCard?.items ?? [];

  // Esc 关菜单 / 关弹框；焦点进弹框，别留在活动栏上。
  useEffect(() => {
    if (!open) return;
    card.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menu) {
        setMenu(false);
        return;
      }
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose, menu]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest(".nd-pcenter__menuWrap")) setMenu(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menu]);

  const toggle = async (row: Row) => {
    if (busy || row.card === null) return;
    setBusy(true);
    try {
      if (row.enabled) await invoke("plugins:disable", { id: row.card.id });
      else await invoke("plugins:enable", { id: row.card.id });
      await refresh();
      // 视觉插件按新的启用状态重新挂一轮，不必重启应用。
      void reloadVisualPlugins();
    } catch {
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const copyId = () => {
    if (activeCard !== null) void navigator.clipboard?.writeText(activeCard.id).catch(() => {});
    setMenu(false);
  };

  if (!open) return null;

  const group = (label: string, list: Row[], on: boolean) =>
    list.length === 0 ? null : (
      <div className="nd-pcenter__group" key={label}>
        <div className="nd-pcenter__groupCap">
          <span className="nd-pcenter__groupBar" />
          {label}
          <b>{list.length}</b>
        </div>
        {list.map((row) => (
          <button
            key={row.key}
            type="button"
            className={`nd-pcenter__item${row.key === active?.key ? " is-active" : ""}${row.enabled ? "" : " is-off"}`}
            aria-current={row.key === active?.key}
            title={row.card?.description ?? row.name}
            style={{ "--pc-hue": String(hueOf(row.card?.id ?? row.key)) } as CSSProperties}
            onClick={() => {
              setPicked(row.key);
              setSub("overview");
              setMenu(false);
              setSheet(null);
            }}
          >
            <span className="nd-pcenter__ico">
              <Icon name={row.icon} size={15} />
            </span>
            <span className="nd-pcenter__itemMain">
              <span className="nd-pcenter__label">{row.name}</span>
              <span className="nd-pcenter__itemMeta">{row.meta}</span>
            </span>
            {row.enabled ? null : <span className="nd-pcenter__tag">{t("pluginCenter.off")}</span>}
            {row.badge > 0 ? (
              <span className="nd-pcenter__badge">{row.badge > 9 ? "9+" : row.badge}</span>
            ) : null}
            <span className={`nd-pcenter__state${on ? "" : " is-off"}`} />
          </button>
        ))}
      </div>
    );

  return createPortal(
    <div
      className="nd-pcenter-scrim"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="nd-pcenter"
        role="dialog"
        aria-modal="true"
        aria-label={t("pluginTray.title")}
        tabIndex={-1}
        ref={card}
      >
        <header className="nd-pcenter__head">
          <span className="nd-pcenter__headIco">
            <Icon name="plug" size={16} />
          </span>
          <h2>{t("pluginTray.title")}</h2>
          <span className="nd-pcenter__headCount">{rows.length}</span>
          <button
            type="button"
            className="nd-pcenter__x"
            aria-label={t("pluginTray.close")}
            title={t("pluginTray.close")}
            onClick={onClose}
          >
            <Icon name="x" size={13} />
          </button>
        </header>

        <div className="nd-pcenter__body">
          <aside className="nd-pcenter__list" aria-label={t("pluginTray.title")}>
            <div className="nd-pcenter__search">
              <div className="nd-pcenter__searchBox">
                <Icon name="search" size={13} />
                <input
                  value={query}
                  placeholder={t("pluginCenter.search")}
                  aria-label={t("pluginCenter.search")}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            </div>
            <div className="nd-pcenter__filters">
              {(["all", "on", "off"] as Filter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`nd-pcenter__fchip${filter === f ? " is-on" : ""}`}
                  onClick={() => setFilter(f)}
                >
                  {f === "all" ? t("pluginCenter.filterAll") : f === "on" ? t("pluginCenter.on") : t("pluginCenter.off")}
                </button>
              ))}
            </div>
            <div className="nd-pcenter__items">
              {group(t("pluginCenter.on"), visible.filter((r) => r.enabled), true)}
              {group(t("pluginCenter.off"), visible.filter((r) => !r.enabled), false)}
              {visible.length === 0 ? <p className="nd-pcenter__empty">{t("pluginCenter.empty")}</p> : null}
            </div>
          </aside>

          <section className="nd-pcenter__pane">
            {active === null ? (
              <p className="nd-pcenter__hint nd-pcenter__hint--pane">{t("pluginTray.empty")}</p>
            ) : (
              <>
                <div
                  className="nd-pcenter__hero"
                  style={{ "--pc-hue": String(hueOf(activeCard?.id ?? active.key)) } as CSSProperties}
                >
                  <span className="nd-pcenter__ico nd-pcenter__ico--hero">
                    <Icon name={active.icon} size={20} />
                  </span>
                  <div className="nd-pcenter__heroId">
                    <div className="nd-pcenter__heroName">
                      {active.name}
                      <span className={`nd-pcenter__heroBadge${active.enabled ? "" : " is-off"}`}>
                        <i />
                        {active.enabled ? t("pluginCenter.on") : t("pluginCenter.off")}
                      </span>
                    </div>
                    <div className="nd-pcenter__heroMeta">
                      <code>{activeCard?.id ?? active.meta}</code>
                      {activeCard === null ? null : (
                        <>
                          <span className="nd-pcenter__sep" />
                          <span>v{activeCard.version}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="nd-pcenter__heroActions">
                    {activeCard === null ? null : (
                      <button
                        type="button"
                        className={`nd-pcenter__switch${active.enabled ? " is-on" : ""}`}
                        role="switch"
                        aria-checked={active.enabled}
                        aria-label={t("pluginCenter.toggle")}
                        disabled={busy}
                        onClick={() => void toggle(active)}
                      >
                        <i />
                      </button>
                    )}
                    {active.entry === null ? null : (
                      <button
                        type="button"
                        className="nd-pcenter__abtn"
                        onClick={() => openPluginEntry(active.entry!.key)}
                      >
                        <Icon name="settings" size={14} />
                        {t("pluginCenter.settings")}
                      </button>
                    )}
                    <div className="nd-pcenter__menuWrap">
                      <button
                        type="button"
                        className="nd-pcenter__abtn is-sq"
                        aria-label={t("pluginCenter.more")}
                        title={t("pluginCenter.more")}
                        onClick={() => setMenu((v) => !v)}
                      >
                        <Icon name="more" size={14} />
                      </button>
                      {menu ? (
                        <div className="nd-pcenter__menu">
                          <button type="button" onClick={copyId}>
                            <Icon name="copy" size={13} />
                            {t("pluginCenter.copyId")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>

                <nav className="nd-pcenter__subtabs">
                  <button
                    type="button"
                    className={`nd-pcenter__subtab${sub === "overview" ? " is-on" : ""}`}
                    onClick={() => setSub("overview")}
                  >
                    {t("pluginCenter.tabOverview")}
                  </button>
                  <button
                    type="button"
                    className={`nd-pcenter__subtab${sub === "contrib" ? " is-on" : ""}`}
                    onClick={() => setSub("contrib")}
                  >
                    {t("pluginCenter.tabContrib")}
                    <span className="nd-pcenter__subN">{activeItems.length}</span>
                  </button>
                </nav>

                <div className="nd-pcenter__scroll">
                  {sub === "overview" ? (
                    <PluginFacts card={activeCard} />
                  ) : (
                    <ContribList items={activeItems} onView={setSheet} />
                  )}
                </div>
                {sheet !== null && activeCard !== null ? (
                  <PluginContributionSheet
                    pluginId={activeCard.id}
                    item={sheet}
                    onClose={() => setSheet(null)}
                  />
                ) : null}
              </>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 右栏「概览」：描述卡 + 真实数据统计 + 按类别分组的贡献卡。 */
function PluginFacts(props: { card: PluginCard | null }) {
  const t = useT();
  const { card } = props;
  if (card === null) return null;

  const groups = KIND_ORDER.map((kind) => ({
    kind,
    entries: card.items.filter((item) => item.kind === kind),
  })).filter((group) => group.entries.length > 0);
  // 清单读不全时（manifest 丢了、只有注册表记录）退回到计数标签，别让右栏空成一张白纸。
  const counts: string[] = [];
  if (groups.length === 0) {
    if (card.skillCount > 0) counts.push(t("workshop.contrib.skills", { count: card.skillCount }));
    if (card.ruleCount > 0) counts.push(t("workshop.contrib.rules", { count: card.ruleCount }));
    if (card.mcpCount > 0) counts.push(t("workshop.contrib.mcp", { count: card.mcpCount }));
    if (card.expertCount > 0) counts.push(t("workshop.contrib.experts", { count: card.expertCount }));
    if (card.contextLayerCount > 0) {
      counts.push(t("workshop.contrib.contextLayers", { count: card.contextLayerCount }));
    }
    for (const title of card.workbenchTitles) counts.push(t("workshop.detail.workbench", { name: title }));
    for (const skin of card.workbenchSkins ?? []) {
      counts.push(t("workshop.uninstall.itemSkin", { skin }));
    }
    if (card.introCount > 0) counts.push(t("workshop.contrib.intro"));
  }

  return (
    <div className="nd-pcenter__info">
      {card.description === "" ? null : <p className="nd-pcenter__desc">{card.description}</p>}

      {card.runtime === undefined ? null : (
        <p className="nd-pcenter__warn">{t("pluginCenter.failed", { reason: card.runtime.reason })}</p>
      )}

      <div className="nd-pcenter__stats">
        <div className="nd-pcenter__stat">
          <span className="nd-pcenter__statK">{t("pluginCenter.tabContrib")}</span>
          <span className="nd-pcenter__statV">{card.items.length}</span>
        </div>
        <div className="nd-pcenter__stat">
          <span className="nd-pcenter__statK">{t("pluginCenter.statVersion")}</span>
          <span className="nd-pcenter__statV">v{card.version}</span>
        </div>
        <div className="nd-pcenter__stat">
          <span className="nd-pcenter__statK">{t("pluginCenter.statInstalled")}</span>
          <span className="nd-pcenter__statV">{card.installedAt.slice(0, 10) || "—"}</span>
        </div>
      </div>

      <PluginContributionGroups pluginId={card.id} items={card.items} />

      {groups.length === 0 ? (
        <section className="nd-team-section">
          <h3>
            <Icon name="layers" size={14} />
            {t("workshop.detail.contributions")}
          </h3>
          {counts.length === 0 ? (
            <p className="nd-skill-install-desc">{t("workshop.detail.none")}</p>
          ) : (
            <div className="nd-expert-detail-tags">
              {counts.map((item, i) => (
                <span key={`${item}-${i}`} className="nd-skill-tile-tag">
                  {item}
                </span>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}

/** 右栏「贡献」：一条一行，点「查看」开正文弹层。 */
function ContribList(props: { items: PluginContributionItem[]; onView(item: PluginContributionItem): void }) {
  const t = useT();
  const { items, onView } = props;
  if (items.length === 0) return <p className="nd-pcenter__empty">{t("pluginCenter.noContrib")}</p>;
  return (
    <div className="nd-pcenter__contribs">
      {items.map((item, i) => (
        <div className="nd-pcenter__contribRow" key={`${item.kind}-${item.name}-${i}`}>
          <span className="nd-bundle-ico">
            <Icon name={KIND_META[item.kind].icon} size={14} />
          </span>
          <span className="nd-pcenter__contribText">
            <b>{item.name}</b>
            <small>{item.description || t(KIND_META[item.kind].note)}</small>
          </span>
          <span className="nd-bundle-badge">{t(KIND_META[item.kind].badge)}</span>
          <button type="button" className="nd-pcenter__abtn" onClick={() => onView(item)}>
            {t("pluginCenter.view")}
          </button>
        </div>
      ))}
    </div>
  );
}
