// Global Launchpad: a grid of workspace clients over a blurred dark backdrop.
// Installed standalone plugins register a tile here; unbuilt built-ins surface a
// "coming soon" notice.
//
// 面板由宿主持有开关：默认皮肤把入口放在侧栏头的产品 logo 上，没有品牌位的
// 皮肤（tty / mystic / food）回落到内置悬浮触发按钮（showTrigger）。

import { useEffect, useRef } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import type { PluginCard } from "../../shared/desktop-messages";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

type Tint = "g1" | "g2" | "g3" | "g4";

/** A client tile derived from an installed plugin's standalone contribution. */
export interface LaunchpadClient {
  key: string;
  pluginId: string;
  standaloneId: string;
  name: string;
  desc: string;
  icon: IconName;
  tint: Tint;
}

const TINTS: Tint[] = ["g1", "g2", "g3", "g4"];

/** 从已安装插件卡片派生可挂到 Launchpad 的独立客户端磁贴；入口缺失的条目不挂。 */
export function clientsFromCards(cards: PluginCard[]): LaunchpadClient[] {
  const out: LaunchpadClient[] = [];
  for (const card of cards) {
    if (!card.enabled) continue;
    for (const s of card.standalone ?? []) {
      if (!s.executable) continue;
      out.push({
        key: `${card.id}::${s.id}`,
        pluginId: card.id,
        standaloneId: s.id,
        name: s.name || card.name,
        desc: card.description,
        icon: (s.icon as IconName) || "plug",
        tint: TINTS[out.length % TINTS.length] ?? "g1",
      });
    }
  }
  return out;
}

/** 内置占位工作台：还没做成插件，点击给「即将推出」提示。 */
const PLACEHOLDERS: Array<{
  id: string;
  icon: IconName;
  labelKey: MessageKey;
  descKey: MessageKey;
  tint: Tint;
}> = [
  { id: "code", icon: "code", labelKey: "launchpad.name.code", descKey: "launchpad.desc.code", tint: "g3" },
  { id: "game", icon: "gamepad2", labelKey: "launchpad.name.game", descKey: "launchpad.desc.game", tint: "g4" },
];

interface Props {
  /** 已安装并启用的独立客户端插件磁贴。 */
  clients: LaunchpadClient[];
  open: boolean;
  onOpenChange(open: boolean): void;
  /** 每次展开面板时回调一次，让宿主重拉最新清单（兜底禁用/卸载后的残留磁贴）。 */
  onShow(): void;
  /** 打开某个独立客户端插件（脱离宿主启动）。 */
  onOpenStandalone(client: LaunchpadClient): void;
  onComingSoon(feature: string): void;
  /** 宿主没有品牌位可挂时，回落内置触发按钮（皮肤侧栏）。 */
  showTrigger?: boolean;
}

export function Launchpad({
  clients,
  open,
  onOpenChange,
  onShow,
  onOpenStandalone,
  onComingSoon,
  showTrigger = false,
}: Props) {
  const t = useT();
  /** 回调每次渲染都是新引用：挂进依赖会反复解绑重挂，用 ref 捕获最新一份。 */
  const onShowRef = useRef(onShow);
  onShowRef.current = onShow;

  useEffect(() => {
    if (open) onShowRef.current();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  const openClient = (client: LaunchpadClient) => {
    onOpenChange(false);
    onOpenStandalone(client);
  };

  const openPlaceholder = (label: string) => {
    onComingSoon(label);
  };

  return (
    <>
      {showTrigger && (
        <button
          type="button"
          className="lp-fab"
          aria-label={t("launchpad.aria")}
          onClick={() => onOpenChange(!open)}
        >
          <Icon name="workshop" size={23} />
        </button>
      )}

      {open && (
        <div className="lp-overlay" onMouseDown={() => onOpenChange(false)}>
          <div className="lp-grid" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={t("launchpad.title")}>
            {clients.map((client, i) => (
              <button
                key={client.key}
                type="button"
                className={`lp-item ${client.tint}`}
                style={{ "--lp-i": i } as React.CSSProperties}
                onClick={() => openClient(client)}
              >
                <span className="lp-icon">
                  <Icon name={client.icon} size={25} />
                </span>
                <span className="lp-text">
                  <span className="lp-name">{client.name}</span>
                  <span className="lp-desc">{client.desc}</span>
                </span>
              </button>
            ))}
            {PLACEHOLDERS.map((tile, pi) => (
              <button
                key={tile.id}
                type="button"
                className={`lp-item ${tile.tint} is-soon`}
                style={{ "--lp-i": clients.length + pi } as React.CSSProperties}
                onClick={() => openPlaceholder(t(tile.labelKey))}
              >
                <span className="lp-badge">{t("launchpad.badge.soon")}</span>
                <span className="lp-icon">
                  <Icon name={tile.icon} size={25} />
                </span>
                <span className="lp-text">
                  <span className="lp-name">{t(tile.labelKey)}</span>
                  <span className="lp-desc">{t(tile.descKey)}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="lp-caption">{t("launchpad.caption")}</div>
        </div>
      )}
    </>
  );
}
