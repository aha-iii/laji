import type { ReactNode } from "react";

import { mcpExploreArgCount } from "../stream-tool-labels";
import type { GrepHit, WebExploreDetail } from "../stream-tool-labels";
import { ExploreJsonPre, formatExploreArgsJson } from "./ExploreMcpPanel";
import { ExploreStepFolds } from "./ExploreStepFolds";
import { openFilePathMenu } from "./FilePathMenuBus";
import { GrepResultsList } from "./GrepResultsList";
import { Icon } from "./Icon";
import { WebExploreHarnessDetail } from "./WebExploreHarnessDetail";

interface Props {
  argumentsJson?: string;
  hits: GrepHit[];
  paths: string[];
  webDetail: WebExploreDetail | null;
  onOpenFile(path: string, line?: number): void;
  compact: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

/** grep / glob / web：与 MCP 同一套参数 / 返回折叠。 */
export function ExploreToolFoldPanel({
  argumentsJson,
  hits,
  paths,
  webDetail,
  onOpenFile,
  compact,
  t,
}: Props) {
  const argsText = formatExploreArgsJson(argumentsJson);
  const argCount = mcpExploreArgCount(argumentsJson);
  const hasWebMeta = Boolean(webDetail?.query || webDetail?.url);
  const hasWebResult = Boolean(
    webDetail && (webDetail.searchHits?.length || webDetail.fetchExcerpt || webDetail.rawOutput),
  );

  const argsBody = hasWebMeta ? (
    <WebExploreHarnessDetail detail={webDetail!} compact={compact} t={t} bare metaOnly />
  ) : argsText ? (
    <ExploreJsonPre text={argsText} />
  ) : null;

  let outputBody: ReactNode = null;
  let outputCount = 0;
  if (hits.length > 0) {
    outputCount = hits.length;
    outputBody = <GrepResultsList hits={hits} onOpenFile={onOpenFile} compact={compact} />;
  } else if (paths.length > 0) {
    outputCount = paths.length;
    outputBody = (
      <div className="explore-step-results">
        {paths.map((p) => (
          <button
            key={p}
            type="button"
            className="explore-step-link"
            onClick={() => onOpenFile(p)}
            title={p}
            onContextMenuCapture={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openFilePathMenu(p, e.clientX, e.clientY);
            }}
          >
            <Icon name="file" size={14} />
            <span>{basename(p)}</span>
          </button>
        ))}
      </div>
    );
  } else if (hasWebResult) {
    outputCount = webDetail!.searchHits?.length ?? 1;
    outputBody = <WebExploreHarnessDetail detail={webDetail!} compact={compact} t={t} bare resultOnly />;
  }

  return (
    <ExploreStepFolds
      args={
        argsBody
          ? {
              summary: t("stream.exploreMcpArgs", { count: hasWebMeta ? (webDetail?.query && webDetail?.url ? 2 : 1) : argCount }),
              body: argsBody,
            }
          : null
      }
      output={
        outputBody
          ? {
              summary:
                outputCount > 0
                  ? t("stream.exploreMcpOutputWithCount", { count: outputCount })
                  : t("stream.exploreMcpOutput"),
              body: outputBody,
            }
          : null
      }
    />
  );
}
