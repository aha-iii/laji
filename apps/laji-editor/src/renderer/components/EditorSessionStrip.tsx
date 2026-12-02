// Editor secondary sidebar — SESSIONS row (VS Code / Cursor-style, same task list as Agent).

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { RunListEntry } from "../../shared/run-list";
import { useT } from "../i18n";
import { WorkspaceAddPopover } from "./WorkspaceAddPopover";

interface Props {
  workspacePath: string;
  workspaceName: string;
  boundSkills: string[];
  boundConnectors: string[];
  onWorkspaceToolDefaultsChange(patch: { defaultSkills?: string[]; defaultConnectors?: string[] }): void;
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  runs: RunListEntry[];
  runsLoading: boolean;
  runsError: string | null;
  activeRunId: string | null;
  historyOpen: boolean;
  hasConversation: boolean;
  onNewTask(): void;
  onOpenRun(run: RunListEntry): void;
  onDismissRun(run: RunListEntry): void;
  onRefresh(): void;
  onToggleHistory(): void;
  onShare?(): void;
}

export function EditorSessionStrip(props: Props) {
  const t = useT();
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);

  return (
    <div className="ed-sessions-block">
      <div className="ed-sessions-head">
        <span className="ed-sessions-label">{t("editor.sessions.title")}</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title={t("sidebar.spaces.addMenu", { name: props.workspaceName })}
          aria-label={t("sidebar.spaces.addMenu", { name: props.workspaceName })}
          onClick={(e) => {
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setAddMenu({ x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <Icon name="plus" size={14} />
        </button>
        <button
          type="button"
          className={`icon-btn ${props.historyOpen ? "active" : ""}`}
          title={t("chat.history")}
          aria-pressed={props.historyOpen}
          onClick={props.onToggleHistory}
        >
          <Icon name="history" size={13} />
        </button>
        <button type="button" className="icon-btn" title={t("settings.mcp.refresh")} onClick={props.onRefresh}>
          <Icon name="refresh" size={12} />
        </button>
        {props.onShare && (
          <button
            type="button"
            className="icon-btn"
            title={t("chat.share")}
            disabled={!props.hasConversation}
            onClick={props.onShare}
          >
            <Icon name="share" size={13} />
          </button>
        )}
      </div>
      <div className="ed-session-strip" role="tablist" aria-label={t("editor.sessions.aria")}>
        <div className="ed-session-scroll">
          {props.runsError ? (
            <span className="ed-session-empty muted">{t("sidebar.tasks.error", { detail: props.runsError })}</span>
          ) : props.runsLoading ? (
            <span className="ed-session-loading muted">{t("sidebar.tasks.loading")}</span>
          ) : props.runs.length === 0 ? (
            <span className="ed-session-empty muted">{t("sidebar.spaces.noTasks")}</span>
          ) : (
            props.runs.map((run) => {
              const active = run.runId === props.activeRunId;
              const draft = run.isDraft === true;
              const running =
                !draft && (run.status === "executing" || run.status === "created" || run.status === "awaiting");
              return (
                <div key={run.runId} className={`ed-session-tab-wrap ${active ? "active" : ""}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`ed-session-tab ${draft ? "draft" : ""} ${running ? "running" : ""}`}
                    title={run.prompt}
                    onClick={() => props.onOpenRun(run)}
                  >
                    <span className={`nd-dot ${draft ? "draft" : run.status}`} />
                    <span className="ed-session-tab-title">{run.title}</span>
                  </button>
                  {!draft ? (
                    <button
                      type="button"
                      className="icon-btn ed-session-tab-close"
                      title={t("sidebar.tasks.delete")}
                      aria-label={t("sidebar.tasks.delete")}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onDismissRun(run);
                      }}
                    >
                      <Icon name="x" size={10} />
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
      {addMenu ? (
        <WorkspaceAddPopover
          x={addMenu.x}
          y={addMenu.y}
          workspacePath={props.workspacePath}
          boundSkills={props.boundSkills}
          boundConnectors={props.boundConnectors}
          onNewTask={props.onNewTask}
          onToolDefaultsChange={props.onWorkspaceToolDefaultsChange}
          onManageSkills={props.onManageSkills}
          onUploadSkill={props.onUploadSkill}
          onManageConnectors={props.onManageConnectors}
          onClose={() => setAddMenu(null)}
        />
      ) : null}
    </div>
  );
}
