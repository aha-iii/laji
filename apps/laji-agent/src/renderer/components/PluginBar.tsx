// 输入框左侧的插件工具条：收起时是一枚露出插件 logo 的胶囊，点开在原地向上展开成竖排图标条。
//
// 为什么放这儿：插件入口原来挤在右缘活动栏（`PluginCenter` 的那颗插头），活动栏一收起就没了；
// 输入框左边这块是天然的空白带，紧贴用户每一次输入，和「随时点开插件」的诉求同址。
// 收起态露的是插件自己的图标（前 3 个 + 数量），展开态每颗图标就是一个入口，
// 点一下交给插件 `open()`（`openPluginEntry`），红点跟着插件上报的 badge 走。
//
// 位置与配色由宿主决定：插件只声明 `{ label, icon }`，这里不读插件样式。
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { openPluginEntry, usePluginEntries } from "../plugin-entries";

/** 和插件中心同一套色相算法：同一个插件在胶囊、工具条、插件中心里颜色一致。
 *  右缘工具胶囊（FloatRail）也用它给工具图标上色，保证两边观感一致。 */
export function hueOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

export function PluginBar() {
  const t = useT();
  const entries = usePluginEntries();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // 展开后点空白 / Esc 收回，和浮层同一套习惯。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // 没有插件交出界面入口时不占位——空胶囊只会变成噪音。
  if (entries.length === 0) return null;

  return (
    <div className="nd-plugin-bar" ref={rootRef}>
      {open ? (
        <div className="nd-plugin-bar__rail" role="toolbar" aria-label={t("pluginTray.title")}>
          {entries.map((entry) => (
            <button
              key={entry.key}
              type="button"
              className="nd-plugin-bar__btn"
              title={entry.label}
              aria-label={entry.label}
              style={{ "--pb-hue": String(hueOf(entry.ownerId)) } as CSSProperties}
              onClick={() => {
                setOpen(false);
                openPluginEntry(entry.key);
              }}
            >
              <span className="nd-plugin-bar__ico">
                <Icon name={entry.icon as IconName} size={16} />
              </span>
              {entry.badge > 0 ? (
                <i className="nd-plugin-bar__badge">{entry.badge > 9 ? "9+" : entry.badge}</i>
              ) : null}
            </button>
          ))}
          <button
            type="button"
            className="nd-plugin-bar__btn nd-plugin-bar__collapse"
            title={t("pluginBar.collapse")}
            aria-label={t("pluginBar.collapse")}
            onClick={() => setOpen(false)}
          >
            <Icon name="chevron" size={15} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="nd-plugin-bar__pill"
          aria-expanded={false}
          aria-label={t("pluginTray.title")}
          title={t("pluginTray.title")}
          onClick={() => setOpen(true)}
        >
          {entries.slice(0, 3).map((entry) => (
            <span
              key={entry.key}
              className="nd-plugin-bar__pico"
              style={{ "--pb-hue": String(hueOf(entry.ownerId)) } as CSSProperties}
            >
              <Icon name={entry.icon as IconName} size={11} />
            </span>
          ))}
        </button>
      )}
    </div>
  );
}
