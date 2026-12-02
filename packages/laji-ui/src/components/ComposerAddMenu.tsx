import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  UiMode,
  ComposerConnectorOption,
  ComposerExpertOption,
  ComposerSkillOption,
} from "@laji/client-core/shared/model";
import { modeKey } from "../format";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { ModeMenuList } from "./mode-meta";
import { ComposerConnectorsFlyout } from "./ComposerConnectorsFlyout";
import { ComposerExpertsFlyout, type ComposerExpertMarketOption } from "./ComposerExpertsFlyout";
import { ComposerSkillsFlyout } from "./ComposerSkillsFlyout";
import { composerAddPopoverBoundary, layoutComposerAddPopoverRoot } from "../composer-add-popover-layout";

export type { ComposerConnectorOption, ComposerSkillOption };

type Panel = "root" | "mode" | "skills" | "connectors" | "experts";

/** 审批模式：CreateRun.approval_mode（+ 菜单入口，与历史 Laji 一致）；模式列表见 mode-meta.tsx */

interface Props {
  open: boolean;
  panel: Panel;
  disabled?: boolean;
  mode: UiMode;
  skills: ComposerSkillOption[];
  connectors: ComposerConnectorOption[];
  experts?: ComposerExpertOption[];
  marketExperts?: ComposerExpertMarketOption[];
  selectedSkills: string[];
  selectedConnectors: string[];
  /** Session-scoped expert picks (composer state), not the global registry. */
  selectedExperts?: string[];
  onOpenChange(open: boolean): void;
  onPanelChange(panel: Panel): void;
  onModeChange(mode: UiMode): void;
  onPickFile(): void;
  onToggleSkill(name: string, enabled: boolean): void;
  onToggleConnector(name: string, enabled: boolean): void;
  onToggleExpert?(id: string, enabled: boolean): void;
  onInstallExpert?(id: string): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
}

export function ComposerAddMenu({
  open,
  panel,
  disabled,
  mode,
  skills,
  connectors,
  experts = [],
  marketExperts = [],
  selectedSkills,
  selectedConnectors,
  selectedExperts = [],
  onOpenChange,
  onPanelChange,
  onModeChange,
  onPickFile,
  onToggleSkill,
  onToggleConnector,
  onToggleExpert,
  onInstallExpert,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onOpenExpertDetail,
  onManageSkills,
  onUploadSkill,
  onManageConnectors,
  onUploadExpert,
  onManageExperts,
}: Props) {
  const t = useT();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [skillQuery, setSkillQuery] = useState("");
  const [connectorQuery, setConnectorQuery] = useState("");
  const [expertQuery, setExpertQuery] = useState("");

  const close = useCallback(() => {
    onOpenChange(false);
    onPanelChange("root");
    setSkillQuery("");
    setConnectorQuery("");
    setExpertQuery("");
  }, [onOpenChange, onPanelChange]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (panel !== "root") {
        onPanelChange("root");
        return;
      }
      close();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close, panel, onPanelChange]);

  useEffect(() => {
    if (!open) {
      setSkillQuery("");
      setConnectorQuery("");
      setExpertQuery("");
    }
  }, [open]);

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    if (q === "") return skills;
    return skills.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
  }, [skills, skillQuery]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    const anchor = el?.parentElement;
    if (!open || !el || !anchor) return;

    const relayout = () => layoutComposerAddPopoverRoot(el, anchor);

    relayout();
    const boundary = composerAddPopoverBoundary(anchor);
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => relayout())
        : null;
    ro?.observe(boundary);
    // Observe the popover itself: async list loads and in-flyout tab switches
    // change its height without touching any dep above — without this the
    // stale `top` leaves the popover floating far above the composer.
    ro?.observe(el);
    window.addEventListener("resize", relayout);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", relayout);
    };
  }, [
    open,
    panel,
    skills.length,
    connectors.length,
    experts.length,
    filteredSkills.length,
    selectedSkills.length,
    selectedConnectors.length,
    selectedExperts.length,
  ]);

  if (!open) return null;

  return (
    <div
      className={`composer-add-root composer-add-root-fixed${panel !== "root" ? " duo" : ""}`}
      ref={rootRef}
    >
      <div className="composer-add-menu" role="menu" id={menuId}>
        <div className="composer-add-divider" />
        <button
          type="button"
          className="composer-add-item has-sub"
          disabled={disabled}
          onClick={() => onPanelChange("mode")}
        >
          {/* 静态图标：审批模式入口不随当前模式变化（值文本展示当前模式即可）。 */}
          <Icon name="listChecks" size={14} />
          <span className="composer-add-item-label">{t("composer.add.approvalModes")}</span>
          <span className="composer-add-item-value">{t(modeKey(mode))}</span>
          <Icon name="chevron" size={12} className="sub-chev" />
        </button>
        <div className="composer-add-divider" />
        <button type="button" className="composer-add-item" disabled={disabled} onClick={() => { onPickFile(); close(); }}>
          <Icon name="attach" size={14} />
          <span>{t("composer.add.image")}</span>
        </button>
        <button
          type="button"
          className="composer-add-item has-sub"
          disabled={disabled}
          onClick={() => onPanelChange("skills")}
        >
          <Icon name="skill" size={14} />
          <span className="composer-add-item-label">{t("composer.add.skills")}</span>
          {selectedSkills.length > 0 ? <span className="composer-add-item-badge">{selectedSkills.length}</span> : null}
          <Icon name="chevron" size={12} className="sub-chev" />
        </button>
        <button
          type="button"
          className="composer-add-item has-sub"
          disabled={disabled}
          onClick={() => onPanelChange("connectors")}
        >
          <Icon name="plug" size={14} />
          <span className="composer-add-item-label">{t("composer.add.connectors")}</span>
          {selectedConnectors.length > 0 ? <span className="composer-add-item-badge">{selectedConnectors.length}</span> : null}
          <Icon name="chevron" size={12} className="sub-chev" />
        </button>
        <button
          type="button"
          className="composer-add-item has-sub"
          disabled={disabled}
          onClick={() => onPanelChange("experts")}
        >
          <Icon name="users" size={14} />
          <span className="composer-add-item-label">{t("composer.add.experts")}</span>
          {selectedExperts.length > 0 ? (
            <span className="composer-add-item-badge">{selectedExperts.length}</span>
          ) : null}
          <Icon name="chevron" size={12} className="sub-chev" />
        </button>
      </div>

      {panel === "mode" ? (
        <div className="composer-add-flyout-wrap">
          <div className="composer-mode-menu composer-mode-menu-inline" role="listbox" aria-label={t("composer.add.approvalModes")}>
            <ModeMenuList mode={mode} disabled={disabled} onSelect={onModeChange} />
          </div>
        </div>
      ) : null}

      {panel === "skills" ? (
        <div className="composer-add-flyout-wrap">
          <ComposerSkillsFlyout
            skills={filteredSkills}
            selected={selectedSkills}
            disabled={disabled}
            query={skillQuery}
            onQueryChange={setSkillQuery}
            onToggle={onToggleSkill}
            onOpenDetail={
              onOpenSkillDetail
                ? (name) => {
                    onOpenSkillDetail(name);
                    close();
                  }
                : undefined
            }
            onUploadSkill={onUploadSkill ? () => { onUploadSkill(); close(); } : undefined}
            onManageSkills={onManageSkills ? () => { onManageSkills(); close(); } : undefined}
          />
        </div>
      ) : null}

      {panel === "connectors" ? (
        <div className="composer-add-flyout-wrap">
          <ComposerConnectorsFlyout
            connectors={connectors}
            selected={selectedConnectors}
            disabled={disabled}
            query={connectorQuery}
            onQueryChange={setConnectorQuery}
            onToggle={onToggleConnector}
            onOpenDetail={
              onOpenConnectorDetail
                ? (name) => {
                    onOpenConnectorDetail(name);
                    close();
                  }
                : undefined
            }
            onOpenSettings={onManageConnectors ? () => { onManageConnectors(); close(); } : undefined}
          />
        </div>
      ) : null}

      {panel === "experts" ? (
        <div className="composer-add-flyout-wrap">
          <ComposerExpertsFlyout
            experts={experts}
            market={marketExperts}
            selected={selectedExperts}
            disabled={disabled}
            query={expertQuery}
            onQueryChange={setExpertQuery}
            onToggle={(id, enabled) => onToggleExpert?.(id, enabled)}
            onInstall={onInstallExpert}
            onOpenDetail={
              onOpenExpertDetail
                ? (id) => {
                    onOpenExpertDetail(id);
                    close();
                  }
                : undefined
            }
            onUploadExpert={onUploadExpert ? () => { onUploadExpert(); close(); } : undefined}
            onManageExperts={onManageExperts ? () => { onManageExperts(); close(); } : undefined}
          />
        </div>
      ) : null}
    </div>
  );
}

export type { Panel as ComposerAddPanel };
