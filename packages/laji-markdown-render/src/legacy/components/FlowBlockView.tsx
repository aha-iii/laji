import { MdIcon } from "../../MdIcon";
import { useMarkdownLabels } from "../../labels-context";
import {
  arrowPillLines,
  detectFlowLayout,
  parseFlowCompare,
  parseFlowSteps,
  splitArrowChain,
  splitFlowInline,
  type FlowInlinePart,
} from "../parse-flow";
import type { FlowRichBlock, RichContentRenderProps } from "../types";

function FlowInline({ parts }: { parts: FlowInlinePart[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.kind === "code" ? (
          <code key={i} className="rc-flow-code">
            {p.value}
          </code>
        ) : (
          <span key={i}>{p.value}</span>
        ),
      )}
    </>
  );
}

function FlowPillRow({ line }: { line: string }) {
  const segments = splitArrowChain(line);
  return (
    <div className="rc-flow-pill">
      {segments.map((seg, i) => (
        <span key={i} className="rc-flow-pill-seg">
          {i > 0 ? <span className="rc-flow-pill-arrow" aria-hidden="true">→</span> : null}
          <span className="rc-flow-pill-label">{seg}</span>
        </span>
      ))}
    </div>
  );
}

function FlowCompareView({
  text,
  copyLabel,
  onCopy,
}: {
  text: string;
  copyLabel: string;
  onCopy: (e: { currentTarget: HTMLButtonElement }) => void;
}) {
  const { oldLines, newLines } = parseFlowCompare(text);
  return (
    <div className="rc-flow-compare">
      <button
        type="button"
        className="rc-card-copy rc-flow-copy"
        title={copyLabel}
        aria-label={copyLabel}
        onClick={onCopy}
      >
        <MdIcon name="copy" size={14} />
      </button>
      {oldLines.map((line, i) => (
        <div key={`o-${i}`} className="rc-flow-compare-old">
          <FlowInline parts={splitFlowInline(line)} />
        </div>
      ))}
      {newLines.map((line, i) => (
        <div key={`n-${i}`} className="rc-flow-compare-new">
          <FlowInline parts={splitFlowInline(line)} />
        </div>
      ))}
    </div>
  );
}

/** Step-by-step flow: mixed UI/mono, optional pill/compare layouts (Cursor-style). */
export function FlowBlockView({ block }: RichContentRenderProps<FlowRichBlock>) {
  const labels = useMarkdownLabels();
  const layout = detectFlowLayout(block.text);

  const onCopy = (e: { currentTarget: HTMLButtonElement }) => {
    void navigator.clipboard.writeText(block.text.trimEnd());
    e.currentTarget.blur();
  };

  return (
    <div className={`rc-flow rc-flow--${layout}`}>
      {layout === "compare" ? (
        <FlowCompareView text={block.text} copyLabel={labels.copy} onCopy={onCopy} />
      ) : layout === "pill" ? (
        <>
          <button type="button" className="rc-card-copy rc-flow-copy" title={labels.copy} aria-label={labels.copy} onClick={onCopy}>
            <MdIcon name="copy" size={14} />
          </button>
          <div className="rc-flow-pills">
            {arrowPillLines(block.text).map((line, i) => (
              <FlowPillRow key={i} line={line} />
            ))}
          </div>
        </>
      ) : (
        <>
          <button type="button" className="rc-card-copy rc-flow-copy" title={labels.copy} aria-label={labels.copy} onClick={onCopy}>
            <MdIcon name="copy" size={14} />
          </button>
          <div className="rc-flow-steps">
          {parseFlowSteps(block.text).map((line, i) => {
            if (line.type === "title") {
              return (
                <div key={i} className="rc-flow-title">
                  {line.body}
                </div>
              );
            }
            if (line.type === "continue") {
              return (
                <div key={i} className="rc-flow-continue">
                  {line.body}
                </div>
              );
            }
            if (line.type === "separator") {
              return (
                <div key={i} className="rc-flow-separator" aria-hidden="true">
                  ↓
                </div>
              );
            }
            const inline = splitFlowInline(line.body);
            return (
              <div key={i} className="rc-flow-step">
                {line.marker ? <span className="rc-flow-marker">{line.marker}</span> : null}
                <span className="rc-flow-step-body">
                  <FlowInline parts={inline} />
                  {line.hint ? <span className="rc-flow-hint">{line.hint}</span> : null}
                </span>
              </div>
            );
          })}
          </div>
        </>
      )}
    </div>
  );
}
