import type { ReactNode } from "react";

interface Fold {
  summary: string;
  body: ReactNode;
}

interface Props {
  args?: Fold | null;
  output?: Fold | null;
}

/** 参数 / 返回子折叠：MCP 与 grep/glob/web 共用，默认收起。 */
export function ExploreStepFolds({ args, output }: Props) {
  if (!args && !output) return null;
  return (
    <div className="explore-step-mcp-children">
      {args ? (
        <details className="explore-step-mcp-fold">
          <summary>{args.summary}</summary>
          {args.body}
        </details>
      ) : null}
      {output ? (
        <details className="explore-step-mcp-fold">
          <summary>{output.summary}</summary>
          {output.body}
        </details>
      ) : null}
    </div>
  );
}
