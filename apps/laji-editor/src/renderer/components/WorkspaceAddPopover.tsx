// Workspace row "+" popover — same shell as ComposerAddMenu (chat + menu).

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ComposerConnectorOption, ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { Icon } from "@nerve-ext/webview/components/Icon";
import { ComposerConnectorsFlyout } from "@laji/ui/components/ComposerConnectorsFlyout";
import { ComposerSkillsFlyout } from "@laji/ui/components/ComposerSkillsFlyout";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";

import { invoke } from "../bridge";
import { useT } from "../i18n";

type Panel = "root" | "skills" | "connectors";

interface Props {
  x: number;
  y: number;
  workspacePath: string;
  boundSkills: string[];
  boundConnectors: string[];
  onNewTask(): void;
  onToolDefaultsChange(patch: { defaultSkills?: string[]; defaultConnectors?: string[] }): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onClose(): void;
}

export function WorkspaceAddPopover({
  x,
  y,
  workspacePath,
  boundSkills,
  boundConnectors,
  onNewTask,
  onToolDefaultsChange,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onManageSkills,
  onUploadSkill,
  onManageConnectors,
  onClose,
}: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<Panel>("root");
  const [skills, setSkills] = useState<ComposerSkillOption[]>([]);
  const [connectors, setConnectors] = useState<ComposerConnectorOption[]>([]);
  const [skillQuery, setSkillQuery] = useState("");
  const [connectorQuery, setConnectorQuery] = useState("");
  const [selectedSkills, setSelectedSkills] = useState<string[]>(() => [...boundSkills]);
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>(() => [...boundConnectors]);

  useEffect(() => {
    setSelectedSkills([...boundSkills]);
    setSelectedConnectors([...boundConnectors]);
  }, [boundSkills, boundConnectors, workspacePath]);

  useEffect(() => {
    void invoke("skills:list", {})
      .then((view) => {
        setSkills(view.skills.map((s) => ({ name: s.name, description: s.description || s.bodyPreview })));
      })
      .catch(() => setSkills([]));
    void invoke("mcp:list", {})
      .then((view) => setConnectors(mcpServersToComposerConnectors(view.servers ?? [])))
      .catch(() => setConnectors([]));
  }, [workspacePath]);

  const close = useCallback(() => {
    setPanel("root");
    setSkillQuery("");
    setConnectorQuery("");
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
  }, [x, y, panel, skills.length, connectors.length]);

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

  const openSkillDetail = (name: string) => {
    onOpenSkillDetail?.(name);
    close();
  };

  const openConnectorDetail = (name: string) => {
    onOpenConnectorDetail?.(name);
    close();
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
          <p className="composer-add-section-label">{t("workspace.add.title", { name: workspacePath.split(/[/\\]/).pop() ?? workspacePath })}</p>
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
            {selectedConnectors.length > 0 ? <span className="composer-add-item-badge">{selectedConnectors.length}</span> : null}
            <Icon name="chevron" size={12} className="sub-chev" />
          </button>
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
            onOpenDetail={onOpenSkillDetail ? openSkillDetail : undefined}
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
            onOpenDetail={onOpenConnectorDetail ? openConnectorDetail : undefined}
            onOpenSettings={onManageConnectors ? () => { onManageConnectors(); close(); } : undefined}
          />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
