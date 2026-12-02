// Workspace row "+" popover — same shell as ComposerAddMenu (chat + menu).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ComposerConnectorOption, ComposerSkillOption, ComposerExpertOption } from "@laji/client-core/shared/model";
import { Icon } from "@nerve-ext/webview/components/Icon";
import { ComposerConnectorsFlyout } from "@laji/ui/components/ComposerConnectorsFlyout";
import { ComposerExpertsFlyout, type ComposerExpertMarketOption } from "@laji/ui/components/ComposerExpertsFlyout";
import { ComposerSkillsFlyout } from "@laji/ui/components/ComposerSkillsFlyout";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";

import type { ExpertListView, ExpertMarketView } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";

type Panel = "root" | "skills" | "connectors" | "experts";

interface Props {
  x: number;
  y: number;
  workspacePath: string;
  boundSkills: string[];
  boundConnectors: string[];
  boundExperts: string[];
  onNewTask(): void;
  onToolDefaultsChange(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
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
  workspacePath,
  boundSkills,
  boundConnectors,
  boundExperts,
  onNewTask,
  onToolDefaultsChange,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onOpenExpertDetail,
  onManageSkills,
  onUploadSkill,
  onManageConnectors,
  onUploadExpert,
  onManageExperts,
  onClose,
}: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<Panel>("root");
  const [skills, setSkills] = useState<ComposerSkillOption[]>([]);
  const [connectors, setConnectors] = useState<ComposerConnectorOption[]>([]);
  const [experts, setExperts] = useState<ComposerExpertOption[]>([]);
  const [marketExperts, setMarketExperts] = useState<ComposerExpertMarketOption[]>([]);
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
  }, [boundSkills, boundConnectors, boundExperts, workspacePath]);

  const loadExperts = useCallback(() => {
    void Promise.all([invoke("experts:list", {}), invoke("experts:market", {})])
      .then(([list, market]: [ExpertListView, ExpertMarketView]) => {
        setExperts(
        list.experts.map((e) => ({
          id: e.id,
          name: e.name,
          description: e.description,
          kind: e.kind === "team" ? "team" : "expert",
        })),
      );
        const installed = new Set(list.experts.map((e) => e.id));
        setMarketExperts(
          market.experts
            .filter((e) => !installed.has(e.id))
            .map((e) => ({ id: e.id, name: e.name, description: e.description })),
        );
      })
      .catch(() => {
        setExperts([]);
        setMarketExperts([]);
      });
  }, []);

  useEffect(() => {
    void invoke("skills:list", {})
      .then((view) => {
        setSkills(view.skills.map((s) => ({ name: s.name, description: s.description || s.bodyPreview })));
      })
      .catch(() => setSkills([]));
    void invoke("mcp:list", {})
      .then((view) => setConnectors(mcpServersToComposerConnectors(view.servers ?? [])))
      .catch(() => setConnectors([]));
    loadExperts();
  }, [workspacePath, loadExperts]);

  const enabledCount = useMemo(() => selectedExperts.length, [selectedExperts]);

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
      if (e.key !== "Escape") return;
      if (panel !== "root") {
        setPanel("root");
        return;
      }
      close();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onDoc), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [close, panel]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const pad = 8;
    const relayout = () => {
      // 与聊天框「+」菜单同尺寸：duo（一级菜单 + 右侧面板）600px，单栏 320px；
      // 视口过窄时改用堆叠（narrow），避免左侧菜单把面板压扁。
      const duo = el.classList.contains("duo");
      const maxWidth = Math.max(200, window.innerWidth - pad * 2);
      const rootWidth = Math.min(duo ? 600 : 320, maxWidth);
      const narrow = duo && maxWidth < 560;
      el.classList.toggle("narrow", narrow);
      el.style.width = `${rootWidth}px`;
      el.style.maxWidth = `${rootWidth}px`;

      // 侧栏弹窗锚在「+」按钮下方：先按锚点 y 把面板高度收住再定位。
      // 否则首帧面板的自然高度会把整个弹窗顶到视口底部，主菜单看起来被钉在下面。
      const flyout = el.querySelector<HTMLElement>(".composer-add-flyout");
      const menuEl = el.querySelector<HTMLElement>(".composer-add-menu");
      const reserved = narrow && menuEl ? menuEl.offsetHeight + 8 : 0;
      const available = Math.floor(window.innerHeight - y - pad * 2 - reserved);
      if (flyout) flyout.style.maxHeight = `${Math.max(120, available)}px`;

      const rect = el.getBoundingClientRect();
      let left = x;
      if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - rect.width - pad);
      let top = y;
      if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - rect.height - pad);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    relayout();
    // Follow window resizes and async content growth (list loads, panel switches).
    window.addEventListener("resize", relayout);
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => relayout())
        : null;
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", relayout);
      ro?.disconnect();
    };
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

  const installExpert = (id: string) => {
    void invoke("experts:install", { id }).then(() => loadExperts());
  };

  const openSkillDetail = (name: string) => {
    onOpenSkillDetail?.(name);
    close();
  };

  const openConnectorDetail = (name: string) => {
    onOpenConnectorDetail?.(name);
    close();
  };

  const openExpertDetail = (id: string) => {
    onOpenExpertDetail?.(id);
    close();
  };

  return createPortal(
    <div
      ref={rootRef}
      className={`composer-add-root composer-add-root-fixed composer-add-anchor-below${panel !== "root" ? " duo" : ""}`}
      style={{ left: x, top: y }}
      role="presentation"
    >
      {/* 与聊天框「+」菜单一致：一级菜单常驻，二级面板贴右侧并排（duo）。 */}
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
        <button type="button" className="composer-add-item has-sub" onClick={() => setPanel("experts")}>
          <Icon name="users" size={14} />
          <span className="composer-add-item-label">{t("workspace.add.experts")}</span>
          {enabledCount > 0 ? <span className="composer-add-item-badge">{enabledCount}</span> : null}
          <Icon name="chevron" size={12} className="sub-chev" />
        </button>
      </div>

      {panel === "skills" ? (
        <div className="composer-add-flyout-wrap">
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
        <div className="composer-add-flyout-wrap">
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

      {panel === "experts" ? (
        <div className="composer-add-flyout-wrap">
          <ComposerExpertsFlyout
            experts={experts}
            market={marketExperts}
            selected={selectedExperts}
            query={expertQuery}
            onQueryChange={setExpertQuery}
            onToggle={toggleExpert}
            onInstall={installExpert}
            onOpenDetail={onOpenExpertDetail ? openExpertDetail : undefined}
            onUploadExpert={onUploadExpert ? () => { onUploadExpert(); close(); } : undefined}
            onManageExperts={onManageExperts ? () => { onManageExperts(); close(); } : undefined}
          />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
