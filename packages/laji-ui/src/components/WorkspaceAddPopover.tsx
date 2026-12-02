import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ComposerConnectorOption, ComposerExpertOption, ComposerSkillOption } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import { ComposerConnectorsFlyout } from "./ComposerConnectorsFlyout";
import { ComposerExpertsFlyout, type ComposerExpertMarketOption } from "./ComposerExpertsFlyout";
import { ComposerSkillsFlyout } from "./ComposerSkillsFlyout";
import { Icon } from "./Icon";

type Panel = "root" | "skills" | "connectors" | "experts";

interface Props {
  x: number;
  y: number;
  workspaceName: string;
  boundSkills: string[];
  boundConnectors: string[];
  /** Enabled expert ids for the current session; empty = no expert persona. */
  boundExperts?: string[];
  skills: ComposerSkillOption[];
  connectors: ComposerConnectorOption[];
  experts?: ComposerExpertOption[];
  /** Bundled-but-not-installed expert entries (optional). */
  marketExperts?: readonly ComposerExpertMarketOption[];
  /**
   * Reason a catalog could not be read (daemon unreachable, unreadable skills dir…).
   * Rendered instead of silently showing an empty list as「你没配」.
   */
  error?: string | null;
  onNewTask(): void;
  onToolDefaultsChange(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  onInstallExpert?(id: string): void;
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
  onClose(): void;
}

export function WorkspaceAddPopover({
  x,
  y,
  workspaceName,
  boundSkills,
  boundConnectors,
  boundExperts = [],
  skills,
  connectors,
  experts = [],
  marketExperts = [],
  error = null,
  onNewTask,
  onToolDefaultsChange,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onOpenExpertDetail,
  onInstallExpert,
  onManageSkills,
  onUploadSkill,
  onManageConnectors,
  onUploadExpert,
  onManageExperts,
  onClose,
}: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const showExperts = experts.length > 0 || marketExperts.length > 0 || onManageExperts !== undefined;
  const [panel, setPanel] = useState<Panel>("root");
  const [skillQuery, setSkillQuery] = useState("");
  const [connectorQuery, setConnectorQuery] = useState("");
  const [expertQuery, setExpertQuery] = useState("");
  const [selectedSkills, setSelectedSkills] = useState<string[]>(() => [...boundSkills]);
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>(() => [...boundConnectors]);
  const [selectedExperts, setSelectedExperts] = useState<string[]>(() => [...boundExperts]);

  useEffect(() => {
    setSelectedSkills([...boundSkills]);
    setSelectedConnectors([...boundConnectors]);
    setSelectedExperts([...boundExperts]);
  }, [boundSkills, boundConnectors, boundExperts]);

  const close = useCallback(() => {
    setPanel("root");
    setSkillQuery("");
    setConnectorQuery("");
    setExpertQuery("");
    onClose();
  }, [onClose]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onDoc), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [close]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = x;
    let top = y;
    if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - rect.width - pad);
    if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - rect.height - pad);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [x, y, panel, skills.length, connectors.length, experts.length]);

  const toggleSkill = (name: string, enabled: boolean) => {
    setSelectedSkills((prev) => {
      const next = enabled ? (prev.includes(name) ? prev : [...prev, name]) : prev.filter((n) => n !== name);
      onToolDefaultsChange({ defaultSkills: next });
      return next;
    });
  };

  const toggleConnector = (name: string, enabled: boolean) => {
    setSelectedConnectors((prev) => {
      const next = enabled ? (prev.includes(name) ? prev : [...prev, name]) : prev.filter((n) => n !== name);
      onToolDefaultsChange({ defaultConnectors: next });
      return next;
    });
  };

  const toggleExpert = (id: string, enabled: boolean) => {
    setSelectedExperts((prev) => {
      const next = enabled ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((n) => n !== id);
      onToolDefaultsChange({ defaultExperts: next });
      return next;
    });
  };

  return createPortal(
    <div
      ref={rootRef}
      className="composer-add-root composer-add-root-fixed"
      style={{ left: x, top: y }}
      role="presentation"
    >
      {panel === "root" ? (
        <div className="composer-add-menu" role="menu">
          <p className="composer-add-section-label">{t("workspace.add.title", { name: workspaceName })}</p>
          {error !== null ? <p className="composer-add-section-label" role="status">{t("workspace.add.catalogError", { reason: error })}</p> : null}
          <div className="composer-add-divider" />
          <button
            type="button"
            className="composer-add-item"
            onClick={() => {
              close();
              onNewTask();
            }}
          >
            <Icon name="plus" size={14} />
            <span>{t("workspace.add.newTask")}</span>
          </button>
          <button type="button" className="composer-add-item has-sub" onClick={() => setPanel("skills")}>
            <Icon name="skill" size={14} />
            <span className="composer-add-item-label">{t("workspace.add.skills")}</span>
            {selectedSkills.length > 0 ? <span className="composer-add-item-badge">{selectedSkills.length}</span> : null}
            <Icon name="chevron" size={12} className="sub-chev" />
          </button>
          <button type="button" className="composer-add-item has-sub" onClick={() => setPanel("connectors")}>
            <Icon name="plug" size={14} />
            <span className="composer-add-item-label">{t("workspace.add.connectors")}</span>
            {selectedConnectors.length > 0 ? (
              <span className="composer-add-item-badge">{selectedConnectors.length}</span>
            ) : null}
            <Icon name="chevron" size={12} className="sub-chev" />
          </button>
          {/* 宿主没接线专家时（旧 Desktop / Editor 面板）不显示这一行，避免点开一个空面板。 */}
          {showExperts ? (
            <button type="button" className="composer-add-item has-sub" onClick={() => setPanel("experts")}>
              <Icon name="users" size={14} />
              <span className="composer-add-item-label">{t("workspace.add.experts")}</span>
              {selectedExperts.length > 0 ? (
                <span className="composer-add-item-badge">{selectedExperts.length}</span>
              ) : null}
              <Icon name="chevron" size={12} className="sub-chev" />
            </button>
          ) : null}
        </div>
      ) : null}

      {panel === "skills" ? (
        <div className="composer-add-flyout-solo-wrap">
          <button type="button" className="composer-add-back" onClick={() => setPanel("root")}>
            <Icon name="chevron" size={12} className="back-chev" />
            {t("workspace.add.skills")}
          </button>
          <ComposerSkillsFlyout
            skills={skills}
            selected={selectedSkills}
            query={skillQuery}
            onQueryChange={setSkillQuery}
            onToggle={toggleSkill}
            onOpenDetail={onOpenSkillDetail ? (name) => { onOpenSkillDetail(name); close(); } : undefined}
            onUploadSkill={onUploadSkill ? () => { onUploadSkill(); close(); } : undefined}
            onManageSkills={onManageSkills ? () => { onManageSkills(); close(); } : undefined}
          />
        </div>
      ) : null}

      {panel === "connectors" ? (
        <div className="composer-add-flyout-solo-wrap">
          <button type="button" className="composer-add-back" onClick={() => setPanel("root")}>
            <Icon name="chevron" size={12} className="back-chev" />
            {t("workspace.add.connectors")}
          </button>
          <ComposerConnectorsFlyout
            connectors={connectors}
            selected={selectedConnectors}
            query={connectorQuery}
            onQueryChange={setConnectorQuery}
            onToggle={toggleConnector}
            onOpenDetail={onOpenConnectorDetail ? (name) => { onOpenConnectorDetail(name); close(); } : undefined}
            onOpenSettings={onManageConnectors ? () => { onManageConnectors(); close(); } : undefined}
          />
        </div>
      ) : null}

      {panel === "experts" ? (
        <div className="composer-add-flyout-solo-wrap">
          <button type="button" className="composer-add-back" onClick={() => setPanel("root")}>
            <Icon name="chevron" size={12} className="back-chev" />
            {t("workspace.add.experts")}
          </button>
          <ComposerExpertsFlyout
            experts={experts}
            market={marketExperts}
            selected={selectedExperts}
            query={expertQuery}
            onQueryChange={setExpertQuery}
            onToggle={toggleExpert}
            onInstall={onInstallExpert}
            onOpenDetail={onOpenExpertDetail ? (id) => { onOpenExpertDetail(id); close(); } : undefined}
            onUploadExpert={onUploadExpert ? () => { onUploadExpert(); close(); } : undefined}
            onManageExperts={onManageExperts ? () => { onManageExperts(); close(); } : undefined}
          />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
