import { useState } from "react";

import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import { formatDuration } from "../format";
import type { WorkPhaseSegment } from "../group-run-items";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";
import { FilesChangedCard } from "./FilesChangedCard";
import { ToolCard } from "./ToolCard";
import { liveShimmerClass } from "../live-shimmer";

interface Props {
  segments: WorkPhaseSegment[];
  runId: string;
  terminal: boolean;
  /** Run still streaming inside this phase (reasoning / tool / interim answer). */
  live: boolean;
  wallMs?: number;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string): void;
  onOpenInBrowser?(path: string): void;
  onCopyFilePath?(path: string): void;
  /** Show the workspace file in the OS file manager. Omit to hide the menu item. */
  onRevealInFolder?(path: string): void;
  loadMedia?: (path: string) => Promise<string | null>;
  onOpenExternal?: (url: string) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
}

export function WorkPhaseBlock({ segments, runId, terminal, live, wallMs, onApprove, onOpenDiff, onOpenFile, onOpenInBrowser, onCopyFilePath, onRevealInFolder, loadMedia, onOpenExternal, onCodeContextMenu }: Props) {
  const { t, tn } = useI18n();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? live;
  const reasoningWords = segments
    .filter((s): s is Extract<WorkPhaseSegment, { kind: "reasoning" }> => s.kind === "reasoning")
    .reduce((n, s) => n + s.item.text.split(/\s+/).filter(Boolean).length, 0);
  const toolCount = segments.filter((s) => s.kind === "tool").length;

  return (
    <div className={`work-phase ${open ? "open" : ""} ${live ? "live" : ""}`}>
      <button type="button" className="work-phase-head" onClick={() => setUserOpen(!open)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <Icon name="sparkles" size={12} className="work-phase-icon" />
        <span className={`work-phase-title ${liveShimmerClass(live)}`.trim()}>{t(live ? "workPhase.live" : "workPhase.done")}</span>
        {!live && wallMs !== undefined && wallMs > 0 && (
          <span className="work-phase-duration muted">{formatDuration(wallMs)}</span>
        )}
        {live && <span className="spinner" aria-hidden />}
        <span className="work-phase-meta muted">
          {reasoningWords > 0 && tn("reasoning.words", reasoningWords)}
          {reasoningWords > 0 && toolCount > 0 && " · "}
          {toolCount > 0 && tn("workPhase.tools", toolCount)}
        </span>
      </button>
      {open && (
        <div className="work-phase-body">
          {segments.map((seg) => {
            switch (seg.kind) {
              case "reasoning":
                return (
                  <pre key={seg.item.id} className="work-phase-reasoning">
                    {seg.item.text}
                  </pre>
                );
              case "assistant":
                return (
                  <div key={seg.item.id} className="work-phase-interim">
                    <Markdown text={seg.item.text} profile="interim" streaming={!terminal && live} loadMedia={loadMedia} onOpenExternal={onOpenExternal} onOpenFile={onOpenFile} onCodeContextMenu={onCodeContextMenu} />
                  </div>
                );
              case "tool":
                return (
                  <ToolCard
                    key={seg.item.id}
                    item={seg.item}
                    runId={runId}
                    runTerminal={terminal}
                    compact
                    onApprove={onApprove}
                    onOpenDiff={onOpenDiff}
                    onOpenFile={onOpenFile}
                  />
                );
              case "files-changed":
                return (
                  <FilesChangedCard
                    key={seg.item.id}
                    files={seg.item.files}
                    checkpointId={seg.item.checkpointId}
                    summary={false}
                    canRestore={false}
                    onOpenFile={onOpenFile}
                    onOpenInBrowser={onOpenInBrowser}
                    onCopyFilePath={onCopyFilePath}
                    onRevealInFolder={onRevealInFolder}
                  />
                );
            }
          })}
        </div>
      )}
    </div>
  );
}
