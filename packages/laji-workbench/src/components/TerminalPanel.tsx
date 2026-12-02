// VS Code-style terminal panel: instance tabs + profile picker + new/kill actions.

import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Icon } from "@laji/ui/components/Icon";

import { useWorkbenchHost } from "../host";
import { TerminalTab } from "./TerminalTab";

interface TerminalProfileView {
  id: string;
  label: string;
}

interface TerminalInstance {
  key: string;
  profileId: string;
  label: string;
}

interface Props {
  theme: "light" | "dark";
  workspaceKey: string;
  /** Host panel is visible (not `display:none`); defers first PTY until true. */
  panelVisible?: boolean;
}

let instanceSeq = 0;

export function TerminalPanel({ theme, workspaceKey, panelVisible = true }: Props) {
  const { invoke, t } = useWorkbenchHost();
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const [profiles, setProfiles] = useState<TerminalProfileView[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [instances, setInstances] = useState<TerminalInstance[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);

  const selectedProfile = profiles.find((p) => p.id === selectedProfileId) ?? profiles[0] ?? null;

  const addTerminal = useCallback(
    (profileId: string, label?: string) => {
      const profile = profiles.find((p) => p.id === profileId) ?? profiles[0];
      if (!profile) return;
      instanceSeq += 1;
      const key = `term-${instanceSeq}`;
      const inst: TerminalInstance = { key, profileId: profile.id, label: label ?? profile.label };
      setInstances((prev) => [...prev, inst]);
      setActiveKey(key);
    },
    [profiles],
  );

  const closeTerminal = useCallback((key: string) => {
    setInstances((prev) => {
      const next = prev.filter((i) => i.key !== key);
      setActiveKey((active) => {
        if (active !== key) return active;
        return next.at(-1)?.key ?? null;
      });
      return next;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void invoke("terminal:profiles", {}).then((raw) => {
      if (cancelled) return;
      const view = raw as { profiles: TerminalProfileView[]; defaultProfileId: string };
      setProfiles(view.profiles);
      setSelectedProfileId(view.defaultProfileId);
      setInstances([]);
      setActiveKey(null);
      if (view.profiles.length > 0) {
        instanceSeq += 1;
        const key = `term-${instanceSeq}`;
        const profile = view.profiles.find((p) => p.id === view.defaultProfileId) ?? view.profiles[0]!;
        const inst: TerminalInstance = { key, profileId: profile.id, label: profile.label };
        setInstances([inst]);
        setActiveKey(key);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceKey, invoke]);

  useEffect(() => {
    if (!profileMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setProfileMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [profileMenuOpen]);

  const onProfilePick = (profileId: string) => {
    setProfileMenuOpen(false);
    if (profileId === selectedProfileId) return;
    setSelectedProfileId(profileId);
    addTerminal(profileId);
  };

  const onNewTerminal = () => {
    if (selectedProfileId) addTerminal(selectedProfileId);
  };

  const onKillActive = () => {
    if (activeKey) closeTerminal(activeKey);
  };

  return (
    <div className="ed-terminal-panel">
      <div className="ed-terminal-toolbar" role="toolbar" aria-label={t("terminal.toolbar")}>
        <div className="ed-terminal-tabs" role="tablist">
          {instances.map((inst) => (
            <div key={inst.key} className={`ed-terminal-tab-wrap ${inst.key === activeKey ? "active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={inst.key === activeKey}
                className="ed-terminal-tab"
                onClick={() => setActiveKey(inst.key)}
              >
                <Icon name="terminal" size={11} />
                <span>{inst.label}</span>
              </button>
              <button
                type="button"
                className="icon-btn ed-terminal-tab-close"
                title={t("terminal.close")}
                aria-label={t("terminal.close")}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTerminal(inst.key);
                }}
              >
                <Icon name="x" size={10} />
              </button>
            </div>
          ))}
        </div>
        <span className="spacer" />
        <div className="ed-terminal-actions" ref={menuRef}>
          <div className="ed-terminal-profile-wrap">
            <button
              type="button"
              className="ed-terminal-profile-btn"
              aria-haspopup="menu"
              aria-expanded={profileMenuOpen}
              aria-controls={menuId}
              title={t("terminal.selectProfile")}
              onClick={() => setProfileMenuOpen((open) => !open)}
            >
              <span>{selectedProfile?.label ?? t("terminal.selectProfile")}</span>
              <Icon name="chevron" size={10} className="ed-terminal-profile-chev" />
            </button>
            {profileMenuOpen && profiles.length > 0 && (
              <div id={menuId} className="ed-terminal-profile-menu" role="menu">
                {profiles.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={p.id === selectedProfileId}
                    className={`ed-terminal-profile-item ${p.id === selectedProfileId ? "active" : ""}`}
                    onClick={() => onProfilePick(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="icon-btn" title={t("terminal.new")} aria-label={t("terminal.new")} onClick={onNewTerminal}>
            <Icon name="plus" size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("terminal.kill")}
            aria-label={t("terminal.kill")}
            disabled={!activeKey}
            onClick={onKillActive}
          >
            <Icon name="trash" size={13} />
          </button>
        </div>
      </div>
      <div className="ed-terminal-instances">
        {instances.map((inst) => (
          <TerminalTab
            key={inst.key}
            theme={theme}
            workspaceKey={workspaceKey}
            instanceKey={inst.key}
            profileId={inst.profileId}
            panelVisible={panelVisible}
            active={inst.key === activeKey}
            onLabel={(label) => {
              setInstances((prev) => prev.map((i) => (i.key === inst.key ? { ...i, label } : i)));
            }}
            onExit={() => closeTerminal(inst.key)}
          />
        ))}
      </div>
    </div>
  );
}
