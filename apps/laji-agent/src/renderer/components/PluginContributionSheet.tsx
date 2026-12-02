// 插件贡献列表 + 点开后的详情弹层：创意工坊详情弹框与插件中心共用这一份。
//
// 两个入口都在卖同一批东西（技能正文、MCP 启动配置、专家提示词、界面包源码），
// 各渲染一套的结果是「同样的卡片，一边能点开、一边点了没反应」。分组顺序、卡片外观、
// 加载态与正文尺寸判定都锁在这里。
//
// 弹层走 body 上的 portal：插件中心把它画在窗口层的弹框里，先前的 `.nd-overlay`（240）
// 会被插件中心的遮罩（2147482000）盖住 —— portal 脱离宿主子树，层级才按 `.nd-bin-viewer-overlay`
// 自己的值算。

import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { Markdown } from "@nerve-ext/webview/components/Markdown";

import type { PluginContributionDetail, PluginContributionItem } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { KIND_META, KIND_ORDER } from "../plugin-kinds";

/** Deterministic hue per name — mirrors the skills-hub tile colours. */
function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

/** 按类别分组排好的贡献卡片；点卡片就地弹出正文。 */
export function PluginContributionGroups(props: { pluginId: string; items: PluginContributionItem[] }) {
  const t = useT();
  const [view, setView] = useState<PluginContributionItem | null>(null);
  const groups = KIND_ORDER.map((kind) => ({
    kind,
    entries: props.items.filter((item) => item.kind === kind),
  })).filter((group) => group.entries.length > 0);

  return (
    <>
      {groups.map((group) => (
        <section key={group.kind} className="nd-team-section">
          <h3>
            <Icon name={KIND_META[group.kind].icon} size={14} />
            {t(KIND_META[group.kind].group)}
            <span className="nd-bundle-count">
              {t("workshop.detail.group.count", { count: group.entries.length })}
            </span>
          </h3>
          <div className="nd-bundle-grid">
            {group.entries.map((item, i) => (
              <button
                key={`${item.kind}-${item.name}-${i}`}
                type="button"
                className="nd-bundle-card"
                title={`${t("workshop.detail.viewHint")}${item.ref ? ` · ${item.ref}` : ""}`}
                onClick={() => setView(item)}
              >
                <span className="nd-bundle-ico">
                  <Icon name={KIND_META[item.kind].icon} size={14} />
                </span>
                <span className="nd-bundle-text">
                  <span className="nd-bundle-name">
                    {item.name}
                    <span className="nd-bundle-badge">{t(KIND_META[item.kind].badge)}</span>
                  </span>
                  <span className="nd-bundle-desc">{item.description || t(KIND_META[item.kind].note)}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      ))}

      {view ? (
        <PluginContributionSheet pluginId={props.pluginId} item={view} onClose={() => setView(null)} />
      ) : null}
    </>
  );
}

/** 单条贡献的正文弹层：技能读 SKILL.md 原文，MCP 给展开后的启动配置。 */
export function PluginContributionSheet(props: {
  pluginId: string;
  item: PluginContributionItem;
  onClose(): void;
}) {
  const t = useT();
  const { pluginId, item, onClose } = props;
  // 先把弹层画出来（带 loading），正文回来再填 —— 读盘很快，但仍不让它看起来「点了没反应」。
  const [detail, setDetail] = useState<PluginContributionDetail | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    invoke("plugins:readContribution", { id: pluginId, kind: item.kind, name: item.name, ref: item.ref })
      .then((next) => {
        if (alive) setDetail(next);
      })
      .catch(() => {
        if (alive) setDetail({ title: item.name, meta: item.ref ? [item.ref] : [], body: "" });
      });
    return () => {
      alive = false;
    };
  }, [pluginId, item]);

  // 捕获阶段拦 Esc：外层弹框也听 Esc，冒泡阶段会先把整个弹框关掉，子层就白开了。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // 尺寸必须在「打开那一刻」就定死：`detail` 是异步读来的，拿“正文是否为空”来判会在加载态
  // （body 还是 null）先按代码弹层铺满，正文到了再塔回普通尺寸 —— 看上去就是“先一个大框
  // 然后一下子变小”。所以只认 ref 的形态：包内相对路径（带斜杠）且不是 markdown。
  const isCode = item.ref.includes("/") && !item.ref.toLowerCase().endsWith(".md");
  const body = detail?.body ?? null;
  // 副标题只承真看得懂的东西：`${env:…}` 这种清单占位符贴出来只是噪声。剩下的一个都没有时
  // 整行不渲染（只剩个“程序”徒牌，和卡片上的类别重复）。
  const meta = (detail?.meta ?? []).filter((part) => part.trim() !== "" && !part.includes("${"));

  return createPortal(
    <div
      className="nd-overlay nd-bin-viewer-overlay"
      onMouseDown={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className={`nd-dialog nd-skill-detail-dialog${isCode ? " nd-bundle-code-dialog" : ""}`}
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-skill-install-head">
          <div className="nd-skill-install-identity">
            <div
              className="nd-skill-tile-icon lg"
              style={{ "--skill-h": String(hueOf(item.name)) } as CSSProperties}
            >
              {(item.name.trim()[0] ?? "?").toUpperCase()}
            </div>
            <div>
              <h2>{detail?.title || item.name}</h2>
              {detail === null ? (
                <p className="nd-skill-install-meta">{t(KIND_META[item.kind].badge)}</p>
              ) : meta.length > 0 ? (
                <p className="nd-skill-install-meta">{[t(KIND_META[item.kind].badge), ...meta].join(" · ")}</p>
              ) : null}
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label={t("workshop.detail.close")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>
        {item.description ? <p className="nd-skill-install-desc">{item.description}</p> : null}
        <div
          className={`nd-skill-detail-body${body !== null && body.trim() === "" ? " nd-skill-detail-body--empty" : ""}`}
        >
          {detail === null ? (
            <div className="nd-skill-detail-body-loading" role="status">
              <span className="spinner" aria-hidden />
              <span>{t("workshop.detail.loading")}</span>
            </div>
          ) : body !== null && body.trim() === "" ? (
            <p className="nd-skill-detail-body-empty">{t("workshop.detail.noBody")}</p>
          ) : (
            <Markdown text={body ?? ""} streaming={false} />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
