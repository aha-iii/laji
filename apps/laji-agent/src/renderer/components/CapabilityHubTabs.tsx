// Capability hub top tabs: Skills · Connectors (the "技能与工具" group).

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

export type CapabilityHubTab = "skills" | "connectors";

interface Props {
  active: CapabilityHubTab;
  onSelect(tab: CapabilityHubTab): void;
}

const TAB_ICONS: Record<CapabilityHubTab, "history" | "plug"> = {
  skills: "history",
  connectors: "plug",
};

const TAB_KEYS: Record<CapabilityHubTab, MessageKey> = {
  skills: "hub.tab.skills",
  connectors: "hub.tab.connectors",
};

export function CapabilityHubTabs({ active, onSelect }: Props) {
  const t = useT();
  const tabs: CapabilityHubTab[] = ["skills", "connectors"];
  return (
    <nav className="nd-cap-hub-tabs" aria-label={t("hub.tabs.aria")}>
      {tabs.map((tab) => (
        <button
          key={tab}
          type="button"
          data-tab={tab}
          className={`nd-cap-hub-tab ${active === tab ? "active" : ""}`}
          onClick={() => onSelect(tab)}
        >
          <Icon name={TAB_ICONS[tab]} size={14} />
          {t(TAB_KEYS[tab])}
        </button>
      ))}
    </nav>
  );
}
