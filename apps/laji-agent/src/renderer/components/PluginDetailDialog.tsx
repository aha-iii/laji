// 插件详情弹层：点开卡片看这个插件到底带来什么、装在哪、能不能卸。
//
// 已装卡片读的是安装快照清单，市场条目读的是索引 JSON，两者字段不同：card 有贡献清单，
// entry 有预览图、发布信息与权限。
//
// 安装前后共用同一套详情布局（hero 卡 + 概览/变更日志/权限三个页签 + 底部操作条）：装完
// 只把底部主按钮从「安装」换成「卸载」，其余内容原地不动。已装插件另走一套插件中心头卡
// 会让点开的同一个插件换一张脸，还丢掉了预览图和发布说明。
// 注意：弹框里不放启停开关和状态徽章 —— 创意工坊列表本身已有启停，弹框只负责读详情。
//
// 已装插件按贡献类别分组，逐条列出名字与一句话说明（`card.items`），骨架复用专家详情的
// `nd-team-section` / `nd-bundle-*` 卡片网格。

import type { CSSProperties } from "react";
import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type {
  PluginCard,
  PluginContributionItem,
  PluginMarketEntry,
  PluginProbeResult,
  PluginReleaseInfo,
} from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { KIND_ORDER } from "../plugin-kinds";
import { openPluginEntry, usePluginEntries } from "../plugin-entries";
import { shortRepo, unavailableText } from "../plugin-meta";
import { PluginContributionGroups } from "./PluginContributionSheet";

interface Props {
  card?: PluginCard;
  entry?: PluginMarketEntry;
  /** Pre-flight verdict for a market row (the grid probes on render). */
  probe?: PluginProbeResult | "checking";
  busy: boolean;
  onClose(): void;
  onInstall?(): void;
  onUninstall?(): void;
  /** External entries: their packages are not Laji packs, so the primary action opens the repo. */
  onOpenRepo?(): void;
}

/** Deterministic hue per name — mirrors the skills-hub tile colours. */
function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

/** 字节转可读大小；catalog 里发布脚本写入的是字节数。 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** release 页地址：底部「发布说明」不依赖接口返回，按 catalog 里的 tag 拼。 */
function releasePageOf(entry: PluginMarketEntry | undefined): string | null {
  const release = entry?.release;
  if (!release) return null;
  return `https://github.com/${release.owner}/${release.repo}/releases/tag/${encodeURIComponent(release.tag)}`;
}

export function PluginDetailDialog({ card, entry, probe, busy, onClose, onInstall, onUninstall, onOpenRepo }: Props) {
  const t = useT();
  const entries = usePluginEntries();
  const name = card?.name ?? entry?.name ?? "";
  const id = card?.id ?? entry?.id ?? "";
  const description = card?.description || entry?.description || "";
  const version = card?.version ?? entry?.version ?? "";
  // External rows are installable when their index points at a fetchable repo;
  // main downloads it and turns its SKILL.md folders into a Laji plugin. Only
  // source-less rows fall back to the repo link.
  const installable = entry?.installable ?? entry?.catalog === "bundled";
  const remote = !card && entry !== undefined && !installable;
  // Pre-flight said "cannot be converted" (DSH runtime plugin, empty repo…):
  // the dialog explains it in place of the install button. No dead button.
  const verdict = !card && probe !== undefined && probe !== "checking" && !probe.ok ? probe : null;
  const blockedReason = verdict ? unavailableText(verdict.kind, verdict.reason, t) : null;

  // 头卡 meta 只留身份三件套：id · 作者 · 来源。版本在 hero 右侧，分类与信任在概览的信息行。
  const meta =
    entry !== undefined
      ? [id, entry.publisher ?? "", entry.source ?? ""].filter(Boolean)
      : ([id, version ? t("workshop.version", { version }) : null].filter(Boolean) as string[]);

  const items: PluginContributionItem[] = card?.items ?? [];
  const groups = KIND_ORDER.map((kind) => ({ kind, entries: items.filter((i) => i.kind === kind) })).filter(
    (g) => g.entries.length > 0,
  );

  // `bundle` is the placeholder kind every external row carries; printing it as
  // a "contribution" told the user nothing.
  const kinds = entry ? entry.kind.filter((k) => k !== "bundle") : [];

  // 原型 C：概览 / 变更日志 / 权限 三个页签恒常都在，不因数据缺失隐藏。
  const [tab, setTab] = useState<"overview" | "changelog" | "permissions">("overview");
  // 发布信息（下载量 + 变更日志）弹窗打开就拉，不等切到变更日志页签。
  const [releaseInfo, setReleaseInfo] = useState<PluginReleaseInfo | null | "loading" | undefined>(undefined);
  useEffect(() => {
    if (releaseInfo !== undefined || !entry?.release) return;
    setReleaseInfo("loading");
    invoke("plugins:releaseInfo", entry.release).then(
      (info) => setReleaseInfo(info),
      () => setReleaseInfo(null),
    );
  }, [entry?.release]);

  // Registry-only fallback: a pack whose manifest went missing still installed files, so the
  // counts stay useful even when we cannot name the individual entries.
  const counts: string[] = [];
  if (card && groups.length === 0) {
    if (card.skillCount > 0) counts.push(t("workshop.contrib.skills", { count: card.skillCount }));
    if (card.ruleCount > 0) counts.push(t("workshop.contrib.rules", { count: card.ruleCount }));
    if (card.mcpCount > 0) counts.push(t("workshop.contrib.mcp", { count: card.mcpCount }));
    if (card.expertCount > 0) counts.push(t("workshop.contrib.experts", { count: card.expertCount }));
    if (card.contextLayerCount > 0) counts.push(t("workshop.contrib.contextLayers", { count: card.contextLayerCount }));
    for (const title of card.workbenchTitles) counts.push(t("workshop.detail.workbench", { name: title }));
    for (const skin of card.workbenchSkins ?? []) counts.push(t("workshop.uninstall.itemSkin", { skin }));
    if (card.introCount > 0) counts.push(t("workshop.contrib.intro"));
  }

  // —— 已装插件：只在 hero 右侧多一个「设置」入口，其余与未装时完全一致。 ——
  const panelEntry = card ? entries.find((e) => e.ownerId === card.id) ?? null : null;
  /** 已装日期（ISO 前 10 位）；未装为空，hero 右侧改显更新日期。 */
  const installedOn = card?.installedAt ? card.installedAt.slice(0, 10) : "";

  const releaseUrl = releasePageOf(entry);
  // 下载量优先用 GitHub 资产下载数（弹窗一打开就拉）；没发布信息的条目就没有这一行。
  const downloads =
    releaseInfo !== undefined && releaseInfo !== null && releaseInfo !== "loading"
      ? releaseInfo.downloads
      : entry !== undefined && entry.downloads > 0
        ? entry.downloads
        : null;
  const media = entry?.preview;
  const videos = media ? [...(media.videos ?? []), ...(media.video ? [media.video] : [])] : [];
  const images = media ? [...(media.images ?? []), ...(media.image ? [media.image] : [])] : [];

  return (
    <div className="nd-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-team-detail-dialog nd-expert-detail-dialog"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-team-detail-hero">
          <div className="nd-detail-hero-card">
            <div className="nd-skill-tile-icon lg" style={{ "--skill-h": String(hueOf(name)) } as CSSProperties}>
              {(name.trim()[0] ?? "?").toUpperCase()}
            </div>
            <div className="nd-team-detail-identity">
              <h2>{name}</h2>
              <p className="nd-team-detail-meta">{meta.join(" · ")}</p>
            </div>
            <div className="nd-detail-hero-ver">
              {version ? <b>v{version}</b> : null}
              {card !== undefined && installedOn !== "" ? (
                <span>{t("workshop.detail.installedOn", { date: installedOn })}</span>
              ) : entry?.updated ? (
                <span>{t("workshop.detail.updatedOn", { date: entry.updated })}</span>
              ) : null}
            </div>
            {panelEntry === null ? null : (
              <button
                type="button"
                className="icon-btn"
                aria-label={t("pluginCenter.settings")}
                title={t("pluginCenter.settings")}
                onClick={() => openPluginEntry(panelEntry.key)}
              >
                <Icon name="settings" size={14} />
              </button>
            )}
            <button type="button" className="icon-btn" aria-label={t("workshop.detail.close")} onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </div>
        </header>

        <div className="nd-detail-tabs" role="tablist">
          {(["overview", "changelog", "permissions"] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? "on" : ""}
              onClick={() => setTab(key)}
            >
              {t(`workshop.detail.tab.${key}`)}
            </button>
          ))}
        </div>

        <div className="nd-team-detail-scroll">
          {tab === "overview" ? (
            <>
              {description ? <p className="nd-skill-install-desc">{description}</p> : null}

              {card?.runtime === undefined ? null : (
                <p className="nd-pcenter__warn">{t("pluginCenter.failed", { reason: card.runtime.reason })}</p>
              )}

              {videos.length + images.length > 0 ? (
                <div className="nd-detail-media">
                  {videos.map((url) => (
                    <video key={url} src={url} controls muted loop playsInline className="nd-detail-media-item" />
                  ))}
                  {images.map((url) => (
                    <img key={url} src={url} alt="" className="nd-detail-media-item" loading="lazy" />
                  ))}
                </div>
              ) : null}

              <dl className="nd-detail-facts">
                {entry?.size !== undefined && entry.size > 0 ? (
                  <>
                    <dt>{t("workshop.detail.size")}</dt>
                    <dd>{formatBytes(entry.size)}</dd>
                  </>
                ) : null}
                {downloads !== null ? (
                  <>
                    <dt>{t("workshop.detail.downloads")}</dt>
                    <dd>{downloads.toLocaleString()}</dd>
                  </>
                ) : null}
                {card !== undefined ? (
                  <>
                    <dt>{t("workshop.detail.contributions")}</dt>
                    <dd>{items.length}</dd>
                  </>
                ) : null}
                {entry !== undefined ? (
                  <>
                    <dt>{t("workshop.detail.trust")}</dt>
                    <dd>
                      <span className="nd-detail-badge">{entry.trust}</span>
                      {entry.permissions.length === 0 ? (
                        <span className="nd-detail-ok">{t("workshop.detail.noSensitive")}</span>
                      ) : null}
                    </dd>
                  </>
                ) : null}
                {entry?.homepage ? (
                  <>
                    <dt>{t("workshop.detail.homepage")}</dt>
                    <dd>
                      <button type="button" className="nd-plugin-repolink" title={entry.homepage} onClick={onOpenRepo}>
                        {shortRepo(entry.homepage)}
                        <Icon name="externalLaunch" size={11} />
                      </button>
                    </dd>
                  </>
                ) : null}
              </dl>

              {card !== undefined && groups.length > 0 ? (
                <PluginContributionGroups pluginId={card.id} items={items} />
              ) : (card === undefined ? kinds : counts).length > 0 ? (
                <section className="nd-detail-sec">
                  <h3 className="nd-detail-sec-title">{t("workshop.detail.contributions")}</h3>
                  <div className="nd-expert-detail-tags">
                    {(card === undefined ? kinds : counts).map((item, i) => (
                      <span key={`${item}-${i}`} className="nd-skill-tile-tag">
                        {item}
                      </span>
                    ))}
                  </div>
                </section>
              ) : card !== undefined ? (
                <p className="nd-skill-install-desc">{t("workshop.detail.none")}</p>
              ) : null}

              {blockedReason !== null ? (
                <p className="nd-plugin-note blocked">
                  <Icon name="ban" size={12} />
                  <span>{blockedReason}</span>
                </p>
              ) : null}
            </>
          ) : tab === "changelog" ? (
            entry?.release === undefined ? (
              <p className="nd-plugin-note">{t("workshop.detail.noChangelog")}</p>
            ) : releaseInfo === undefined || releaseInfo === "loading" ? (
              <p className="nd-plugin-note">{t("workshop.detail.changelogLoading")}</p>
            ) : releaseInfo === null ? (
              <p className="nd-plugin-note">{t("workshop.detail.changelogUnavailable")}</p>
            ) : (
              <>
                <pre className="nd-release-notes">{releaseInfo.notes.trim() || t("workshop.detail.noChangelog")}</pre>
                <div className="nd-release-meta">
                  <span>{t("workshop.detail.releaseDownloads", { count: releaseInfo.downloads.toLocaleString() })}</span>
                  <button
                    type="button"
                    className="nd-plugin-repolink"
                    onClick={() => void invoke("shell:openExternal", { url: releaseInfo.url }).catch(() => {})}
                  >
                    {t("workshop.detail.releasePage")}
                    <Icon name="externalLaunch" size={11} />
                  </button>
                </div>
              </>
            )
          ) : (entry?.permissions ?? []).length > 0 ? (
            <div className="nd-expert-detail-tags">
              {(entry?.permissions ?? []).map((item) => (
                <span key={item} className="nd-skill-tile-tag">
                  {item}
                </span>
              ))}
            </div>
          ) : (
            <p className="nd-plugin-note">{t("workshop.detail.noSensitive")}</p>
          )}
        </div>

        <div className="nd-detail-actions">
          {releaseUrl === null ? null : (
            <button
              type="button"
              className="nd-confirm-btn"
              onClick={() => void invoke("shell:openExternal", { url: releaseUrl }).catch(() => {})}
            >
              {t("workshop.detail.releasePage")}
            </button>
          )}
          {card !== undefined ? (
            <button
              type="button"
              className="nd-confirm-btn nd-confirm-btn-danger"
              disabled={busy}
              onClick={onUninstall}
            >
              {t("workshop.uninstall")}
            </button>
          ) : blockedReason !== null || remote ? (
            // Nothing to install: the only action left is looking at the source.
            <button type="button" className="nd-confirm-btn nd-confirm-btn-primary" disabled={busy} onClick={onOpenRepo}>
              {t("workshop.market.openRepo")}
            </button>
          ) : (
            <button type="button" className="nd-confirm-btn nd-confirm-btn-primary" disabled={busy} onClick={onInstall}>
              {t("workshop.market.install")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
