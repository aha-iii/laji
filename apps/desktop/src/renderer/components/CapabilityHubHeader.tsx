// Shared hero + optional stats for Skills / Connectors hub pages.

import type { ReactNode } from "react";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { CapabilityHubTabs, type CapabilityHubTab } from "./CapabilityHubTabs";

interface Props {
  active: CapabilityHubTab;
  titleKey: MessageKey;
  subtitleKey: MessageKey;
  onSelect(tab: CapabilityHubTab): void;
  onExperts(): void;
  actions?: ReactNode;
  stats?: ReactNode;
}

export function CapabilityHubHeader({ active, titleKey, subtitleKey, onSelect, onExperts, actions, stats }: Props) {
  const t = useT();
  return (
    <header className="nd-cap-hub-header">
      <CapabilityHubTabs active={active} onSelect={onSelect} onExperts={onExperts} />
      <div className="nd-cap-hub-intro">
        <div className="nd-cap-hub-intro-text">
          <h1>{t(titleKey)}</h1>
          <p>{t(subtitleKey)}</p>
        </div>
        {actions ? <div className="nd-cap-hub-intro-actions">{actions}</div> : null}
      </div>
      {stats ? <div className="nd-cap-hub-stats">{stats}</div> : null}
    </header>
  );
}
