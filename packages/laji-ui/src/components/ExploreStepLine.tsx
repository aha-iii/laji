import type { MouseEvent as ReactMouseEvent } from "react";

import { formatToolProgressLine } from "@laji/client-core/shared/tool-progress";
import type { RunItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "../activity-stream-group";
import { priorToolsBefore } from "../side-result-display";
import {
  exploreStepHits,
  exploreStepLabel,
  exploreStepOpenTarget,
  exploreStepPaths,
  exploreStepView,
  isMcpExploreLine,
  isReadExploreLine,
  isWebExploreLine,
  mcpExploreOutput,
  webExploreDetail,
} from "../stream-tool-labels";
import { buildHarnessStreamModel } from "../harness-stream-kind";
import { liveShimmerClass } from "../live-shimmer";
import { openFilePathMenu } from "./FilePathMenuBus";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { ExploreMcpPanel } from "./ExploreMcpPanel";
import { ExploreToolFoldPanel } from "./ExploreToolFoldPanel";
import { Icon } from "./Icon";

interface Props {
  line: StreamLineData;
  onOpenFile(path: string, line?: number, endLine?: number): void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  compact?: boolean;
  inExploreGroup?: boolean;
  /** Trailing explore step while run is live — keep shimmer until the next tool starts. */
  trailLive?: boolean;
  /** For read_tool_artifact labels (MCP origin + segment meta). */
  allRunItems?: readonly RunItem[];
}

/** One explore step — muted step-label + optional 参数/返回 folds below. */
export function ExploreStepLine({
  line,
  onOpenFile,
  t,
  compact = false,
  inExploreGroup = false,
  trailLive = false,
  allRunItems,
}: Props) {
  const view = exploreStepView(line, t);
  const target = exploreStepOpenTarget(line);
  const hits = exploreStepHits(line);
  const paths = exploreStepPaths(line);
  const running = line.kind === "tool-running";
  const live = running || trailLive;
  const openPath = target?.path ?? view.openPath;
  const showHitList = hits.length > 0;
  const showPathList = paths.length > 0 && hits.length === 0;
  const summaryClickable = Boolean(openPath) && !showHitList && !showPathList;
  const stepLabel = timelineLabel(line, t, trailLive);

  const openAt = (path: string, lineNo?: number, endLine?: number) => {
    onOpenFile(path, lineNo ?? target?.line, endLine ?? target?.endLine);
  };

  /** Same four-item menu the file chips and change cards use; the harness row
   *  inside stops propagation, so this only fires for the plain label variant. */
  const pathMenu = openPath
    ? (e: ReactMouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        openFilePathMenu(openPath, e.clientX, e.clientY);
      }
    : undefined;

  const renderSummaryLabel = () => {
    const priorTools =
      allRunItems && (line.kind === "tool-running" || line.kind === "tool-plain")
        ? priorToolsBefore(allRunItems, line.tool)
        : undefined;
    const harness = buildHarnessStreamModel(line, t, { trailLive, priorTools });
    if (harness) {
      const failed = line.kind === "tool-plain" && line.failed;
      return (
        <HarnessStreamRow
          model={harness}
          failed={failed}
          shimmerName={false}
          onOpenPath={openPath ? (p) => openAt(p) : undefined}
          className={inExploreGroup ? "harness-stream-row--explore-step" : undefined}
        />
      );
    }
    if (summaryClickable && openPath) {
      return (
        <button
          type="button"
          className="explore-step-label explore-step-label-link"
          title={openPath}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openAt(openPath);
          }}
        >
          {stepLabel}
        </button>
      );
    }
    return (
      <span className={`explore-step-label${live ? " live" : ""} ${liveShimmerClass(live)}`.trim()}>{stepLabel}</span>
    );
  };

  const webDetail = isWebExploreLine(line) ? webExploreDetail(line) : null;
  const hasWebBody = Boolean(
    webDetail &&
      (webDetail.query ||
        webDetail.url ||
        webDetail.searchHits?.length ||
        webDetail.fetchExcerpt ||
        webDetail.rawOutput),
  );
  const isMcp = isMcpExploreLine(line);
  const toolArgsJson =
    (line.kind === "tool-running" || line.kind === "tool-plain") && line.tool.argumentsJson
      ? line.tool.argumentsJson
      : undefined;
  const hasToolArgs = Boolean(toolArgsJson?.trim() && toolArgsJson.trim() !== "{}");
  const mcpOutput = isMcp ? mcpExploreOutput(line) : null;
  const hasMcpBody = Boolean(isMcp && (hasToolArgs || mcpOutput));
  // 上下文取回工具（read_cleared_result）**不在这里**：它是
  // `toolCategory=other`，走不到 explore 组，由 `GatePullHarnessRow` 单独渲染。
  const hasToolFolds = !isMcp && (showHitList || showPathList || hasWebBody || hasToolArgs);
  const hasInnerFolds = hasMcpBody || hasToolFolds;
  const progressLine = running ? formatToolProgressLine(line.tool) : undefined;
  const exploreFlatPadChev = inExploreGroup ? " explore-step-flat--pad-chev" : "";

  if (isReadExploreLine(line) || !hasInnerFolds) {
    return (
      <div
        className={`explore-step explore-step-flat${inExploreGroup ? " explore-step-in-timeline" : ""}${exploreFlatPadChev}${live ? " live" : ""}${trailLive ? " explore-step-trail-live" : ""}`}
        onContextMenu={pathMenu}
      >
        {renderSummaryLabel()}
        {progressLine ? <span className="explore-step-progress muted">{progressLine}</span> : null}
      </div>
    );
  }

  const trail = `${inExploreGroup ? " explore-step-in-timeline" : ""}${live ? " live" : ""}${trailLive ? " explore-step-trail-live" : ""}`;
  const inner = isMcp ? (
    <ExploreMcpPanel argumentsJson={toolArgsJson} output={mcpOutput} t={t} />
  ) : (
    <ExploreToolFoldPanel
      argumentsJson={toolArgsJson}
      hits={hits}
      paths={paths}
      webDetail={webDetail}
      onOpenFile={(p, lineNo) => openAt(p, lineNo)}
      compact={compact || inExploreGroup}
      t={t}
    />
  );

  return (
    <div className={`explore-step explore-step-flat explore-step-mcp-wrap${trail}`}>
      <details className="explore-step-mcp-outer">
        <summary className="explore-step-mcp-outer-summary" onContextMenu={pathMenu}>
          <Icon name="chevron" size={12} className="chev" />
          {renderSummaryLabel()}
        </summary>
        <div className="explore-step-mcp-outer-body">
          {progressLine ? <span className="explore-step-progress muted">{progressLine}</span> : null}
          {inner}
        </div>
      </details>
    </div>
  );
}

function timelineLabel(
  line: StreamLineData,
  t: (key: string, vars?: Record<string, string | number>) => string,
  trailLive: boolean,
): string {
  const source =
    trailLive && line.kind === "tool-plain"
      ? ({ ...line, kind: "tool-running" as const, label: line.label } satisfies StreamLineData)
      : line;
  return exploreStepLabel(source, t)
    .replace(/`/g, "")
    .replace(/L(\d+)-(\d+)/g, "L$1–$2");
}
