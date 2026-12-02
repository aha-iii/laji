// Capability hub top tabs: Skills · Connectors (Workshop hidden for now).

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

export type CapabilityHubTab = "workshop" | "skills" | "connectors";

interface Props {
  active: CapabilityHubTab;
  onSelect(tab: CapabilityHubTab): void;
}

const TAB_ICONS: Record<CapabilityHubTab, "layers" | "history" | "plug"> = {
  workshop: "layers",
  skills: "history",
  connectors: "plug",
};

const TAB_KEYS: Record<CapabilityHubTab, MessageKey> = {
  workshop: "hub.tab.workshop",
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
