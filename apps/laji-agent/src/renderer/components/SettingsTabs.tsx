// 设置页内二级 tab：与「安全」页（SecuritySettings.tsx）同一套外观。
// 每个 tab 只渲染自己的内容，长页面不再一路往下滚；模型 / 皮肤 / 安全有自己的布局，不用这个组件。

import { useState } from "react";
import type { ReactNode } from "react";

export interface SettingsTab {
  id: string;
  label: string;
  /** 分组头右侧的操作（恢复默认 / 刷新 / 保存）。 */
  actions?: ReactNode;
  /** 卡片本体；标题由 tab 栏和下面的 tabhead 负责，这里不要再重复一个 h3。 */
  content: ReactNode;
}

interface Props {
  tabs: readonly SettingsTab[];
  ariaLabel: string;
  /** 渲染在 tab 栏与分组头之间（例如作用域选择器）；不传则无。 */
  afterTabs?: ReactNode;
}

export function SettingsTabs({ tabs, ariaLabel, afterTabs }: Props) {
  const [selected, setSelected] = useState("");
  // tabs 可以是异步加载出来的（用户规则）；选中项失效时自动落到第一个。
  const activeId = tabs.some((item) => item.id === selected) ? selected : tabs[0]?.id;
  const active = tabs.find((item) => item.id === activeId);
  if (!active) return null;

  return (
    <>
      <div className="nd-settings-tabs" role="tablist" aria-label={ariaLabel}>
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={item.id === activeId}
            className={item.id === activeId ? "on" : ""}
            onClick={() => setSelected(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {afterTabs}
      <div className="nd-settings-tabhead">
        <h3>{active.label}</h3>
        {active.actions ? <div className="nd-settings-tabhead-actions">{active.actions}</div> : null}
      </div>
      {active.content}
    </>
  );
}
