import { useMemo } from "react";

import { highlightCode } from "../code-highlight";
import { mcpExploreArgCount, mcpExploreResultHint, prettyMcpJson } from "../stream-tool-labels";
import { ExploreStepFolds } from "./ExploreStepFolds";

interface Props {
  argumentsJson?: string;
  output?: string | null;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function formatExploreArgsJson(argumentsJson?: string): string | null {
  const raw = argumentsJson?.trim();
  if (!raw || raw === "{}") return null;
  return prettyMcpJson(raw);
}

export function ExploreJsonPre({ text }: { text: string }) {
  const html = useMemo(() => highlightCode(text, "json"), [text]);
  return (
    <pre className="explore-step-mcp-code">
      <code className="language-json hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

/** MCP 入参 / 返回：Harness 行下的子级折叠，默认收起。 */
export function ExploreMcpPanel({ argumentsJson, output, t }: Props) {
  const argsText = useMemo(() => formatExploreArgsJson(argumentsJson), [argumentsJson]);
  const argCount = mcpExploreArgCount(argumentsJson);
  const outputRaw = output?.trim() || null;
  const outputText = useMemo(() => (outputRaw ? prettyMcpJson(outputRaw) : null), [outputRaw]);
  const outputHint = outputRaw ? mcpExploreResultHint(outputRaw) : null;

  return (
    <ExploreStepFolds
      args={
        argsText
          ? { summary: t("stream.exploreMcpArgs", { count: argCount }), body: <ExploreJsonPre text={argsText} /> }
          : null
      }
      output={
        outputText
          ? {
              summary: outputHint
                ? t("stream.exploreMcpOutputWithCount", { count: outputHint })
                : t("stream.exploreMcpOutput"),
              body: <ExploreJsonPre text={outputText} />,
            }
          : null
      }
    />
  );
}
