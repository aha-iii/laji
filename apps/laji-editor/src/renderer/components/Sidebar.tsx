// Left rail: spaces with nested tasks (Cursor-style), primary nav, profile footer.
// New tasks are created per space via the row "+" button. Space order is manual (drag).

import { useEffect, useMemo, useState, type DragEvent } from "react";

import { AppLogo } from "@nerve-ext/webview/components/AppLogo";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ConnectionState } from "@laji/client-core/shared/model";

import type { WorkspaceState } from "../../shared/desktop-messages";
import { formatProfileDisplayName, profileInitials, profilePlanLabel } from "../../shared/profile";
import type { RunListEntry } from "../../shared/run-list";
import { buildWorkspaceTaskTree, relativeTime, sameWorkspace, sessionTaskRuns } from "../../shared/run-list";
import type { DesktopSettings } from "../../shared/settings";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

interface Props {
  workspace: WorkspaceState | null;
  runs: RunListEntry[] | null;
  runsError: string | null;
  activeRunId: string | null;
  route: "main" | "settings" | "connectors" | "usage" | "skills" | "workshop";
  settings: DesktopSettings;
  connection: ConnectionState | null;
  onNewTaskInWorkspace(path: string): void;
  onStartNewTask(): void;
  onNavigate(route: "main" | "settings" | "connectors" | "usage" | "skills" | "workshop" | "experts"): void;
  onOpenRun(run: RunListEntry): void;
  onDismissRun(run: RunListEntry): void;
  onOpenWorkspace(path: string): void;
  onRemoveWorkspace(path: string): void;
  onReorderWorkspaces(paths: string[]): void;
  onPickWorkspace(): void;
  onRefreshRuns(): void;
  onComingSoon(feature: string): void;
  onDaemonClick(): void;
}

export function Sidebar(props: Props) {
  const t = useT();
  const [osUser, setOsUser] = useState("");
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropPath, setDropPath] = useState<string | null>(null);
  const current = props.workspace?.current ?? null;
  const sessionRuns = useMemo(() => sessionTaskRuns(props.runs ?? []), [props.runs]);
  const spaceTree = useMemo(
    () => buildWorkspaceTaskTree(props.workspace?.recent ?? [], sessionRuns),
    [props.workspace?.recent, sessionRuns],
  );
  const nowMs = Date.now();

  useEffect(() => {
    void invoke("app:info", {}).then(
      (info) => setOsUser(info.osUser ?? ""),
      () => setOsUser(""),
    );
  }, []);

  const displayName = useMemo(() => formatProfileDisplayName(osUser), [osUser]);
  const initials = useMemo(() => profileInitials(displayName), [displayName]);
  const planLabel = useMemo(() => profilePlanLabel(props.settings), [props.settings]);
  const daemonConnected = props.connection?.status === "connected";
  const profileTitle = daemonTooltip(t, props.connection);

  const reorderSpaces = (from: string, to: string) => {
    if (from === to) return;
    const paths = spaceTree.map((s) => s.path);
    const fromIdx = paths.indexOf(from);
    const toIdx = paths.indexOf(to);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...paths];
    const [item] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, item!);
    props.onReorderWorkspaces(next);
  };

  const onSpaceDragStart = (e: DragEvent, space: { path: string; kind: string }) => {
    if (space.kind === "workbench") {
      e.preventDefault();
      return;
    }
    setDragPath(space.path);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", space.path);
  };

  const onSpaceDragOver = (e: DragEvent, space: { path: string; kind: string }) => {
    if (space.kind === "workbench" || !dragPath || dragPath === space.path) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropPath(space.path);
  };

  const onSpaceDrop = (e: DragEvent, space: { path: string; kind: string }) => {
    e.preventDefault();
    if (space.kind === "workbench" || !dragPath) return;
    reorderSpaces(dragPath, space.path);
    setDragPath(null);
    setDropPath(null);
  };

  const endDrag = () => {
    setDragPath(null);
    setDropPath(null);
  };

  return (
    <aside className="nd-sidebar">
      <div className="nd-sidebar-top">
        <AppLogo size={22} />
        <span>{t("app.name")}</span>
      </div>

      <nav className="nd-primary-nav" aria-label={t("sidebar.nav.aria")}>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "main" ? "active" : ""}`}
          onClick={() => {
            props.onNavigate("main");
            props.onStartNewTask();
          }}
        >
          <Icon name="message" size={14} />
          <span>{t("sidebar.nav.assistant")}</span>
        </button>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "workshop" || props.route === "skills" || props.route === "connectors" ? "active" : ""}`}
          onClick={() => props.onNavigate("skills")}
        >
          <Icon name="layers" size={14} />
          <span>{t("sidebar.nav.workshop")}</span>
        </button>
      </nav>

      <div className="nd-sidebar-scroll">
        <div className="nd-section-head">
          <span>{t("sidebar.spaces")}</span>
          <span className="spacer" />
          <button className="icon-btn" title={t("settings.mcp.refresh")} onClick={props.onRefreshRuns}>
            <Icon name="refresh" size={12} />
          </button>
          <button className="icon-btn" title={t("sidebar.spaces.add")} onClick={props.onPickWorkspace}>
            <Icon name="plus" size={12} />
          </button>
        </div>

        {props.runsError ? (
          <div className="nd-empty-hint">{t("sidebar.tasks.error", { detail: props.runsError })}</div>
        ) : props.runs === null ? (
          <div className="nd-empty-hint">{t("sidebar.tasks.loading")}</div>
        ) : spaceTree.length === 0 ? (
          <div className="nd-empty-hint">{t("sidebar.spaces.empty")}</div>
        ) : (
          spaceTree.map((space) => {
            const isCurrent = current !== null && sameWorkspace(space.path, current.path);
            const label = space.kind === "workbench" ? t("sidebar.spaces.workbench") : space.name;
            const draggable = space.kind !== "workbench";
            return (
              <div
                key={space.path}
                className={`nd-space-block${dragPath === space.path ? " dragging" : ""}${dropPath === space.path ? " drop-target" : ""}`}
                onDragOver={(e) => onSpaceDragOver(e, space)}
                onDrop={(e) => onSpaceDrop(e, space)}
                onDragLeave={() => dropPath === space.path && setDropPath(null)}
              >
                <div className={`nd-space-row ${isCurrent ? "active" : ""}`}>
                  {draggable ? (
                    <span
                      className="nd-drag-handle"
                      title={t("sidebar.spaces.reorder")}
                      draggable
                      onDragStart={(e) => onSpaceDragStart(e, space)}
                      onDragEnd={endDrag}
                    >
                      ⋮⋮
                    </span>
                  ) : (
                    <span className="nd-space-gutter" aria-hidden />
                  )}
                  <button
                    className="nd-space-name nd-plain"
                    title={space.path}
                    onClick={() => props.onOpenWorkspace(space.path)}
                  >
                    {label}
                  </button>
                  <button
                    className="icon-btn nd-space-new"
                    title={t("sidebar.spaces.newTask", { name: label })}
                    onClick={() => props.onNewTaskInWorkspace(space.path)}
                  >
                    <Icon name="plus" size={12} />
                  </button>
                  {space.inRecents && space.kind !== "workbench" ? (
                    <button
                      className="icon-btn nd-remove"
                      title={t("sidebar.spaces.remove")}
                      onClick={() => props.onRemoveWorkspace(space.path)}
                    >
                      <Icon name="x" size={11} />
                    </button>
                  ) : null}
                </div>
                {space.runs.length > 0 && (
                  <ul className="nd-space-tasks">
                    {space.runs.map((run) => {
                      const draft = run.isDraft === true;
                      const running =
                        !draft &&
                        (run.status === "executing" || run.status === "created" || run.status === "awaiting");
                      return (
                        <li key={run.runId}>
                          <div
                            className={`nd-item ${run.runId === props.activeRunId ? "active" : ""} ${draft ? "draft" : ""} ${running ? "running" : ""}`}
                            role="button"
                            tabIndex={0}
                            title={`${run.prompt}\n${run.runId}`}
                            onClick={() => props.onOpenRun(run)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                props.onOpenRun(run);
                              }
                            }}
                          >
                            <span className={`nd-dot ${draft ? "draft" : run.status}`} />
                            <span className="nd-item-title">{run.title}</span>
                            <span className="nd-item-meta">
                              {draft
                                ? t("sidebar.tasks.draftHint")
                                : formatRelative(t, run.latestActivityAtMs ?? run.createdAtMs, nowMs)}
                            </span>
                            {!draft ? (
                              <button
                                type="button"
                                className="icon-btn nd-remove"
                                title={t("sidebar.tasks.delete")}
                                aria-label={t("sidebar.tasks.delete")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  props.onDismissRun(run);
                                }}
                              >
                                <Icon name="x" size={11} />
                              </button>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="nd-sidebar-bottom">
        <div className="nd-sidebar-profile">
          <button type="button" className="nd-sidebar-profile-main" title={profileTitle} onClick={props.onDaemonClick}>
            <span className={`nd-sidebar-avatar${daemonConnected ? " connected" : ""}`} aria-hidden>
              {initials}
            </span>
            <span className="nd-sidebar-profile-text">
              <span className="nd-sidebar-profile-name">{displayName}</span>
              <span className="nd-sidebar-profile-plan">{planLabel}</span>
            </span>
          </button>
          <div className="nd-sidebar-profile-actions">
            <button type="button" className="icon-btn" title={t("sidebar.profile.usage")} onClick={() => props.onNavigate("usage")}>
              <Icon name="layers" size={15} />
            </button>
            <button type="button" className="icon-btn" title={t("sidebar.settings")} onClick={() => props.onNavigate("settings")}>
              <Icon name="settings" size={15} />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

function daemonTooltip(t: (k: MessageKey, p?: Record<string, string | number>) => string, c: ConnectionState | null): string {
  const socket = c?.socketPath ?? "";
  switch (c?.status) {
    case "connected":
      return socket ? `${t("daemon.connected", { version: c.version ?? "" })}\n${socket}` : t("daemon.connected", { version: c.version ?? "" });
    case "starting":
      return t("daemon.starting");
    case "connecting":
      return t("daemon.connecting");
    default:
      return t("daemon.disconnected");
  }
}

function formatRelative(t: (k: MessageKey, p?: Record<string, string | number>) => string, ms: number, nowMs: number): string {
  const rel = relativeTime(ms, nowMs);
  switch (rel.unit) {
    case "now":
      return t("time.now");
    case "minutes":
      return t("time.minutes", { n: rel.value });
    case "hours":
      return t("time.hours", { n: rel.value });
    case "days":
      return t("time.days", { n: rel.value });
    case "date":
      return rel.ms === 0 ? "" : new Date(rel.ms).toLocaleDateString();
  }
}
