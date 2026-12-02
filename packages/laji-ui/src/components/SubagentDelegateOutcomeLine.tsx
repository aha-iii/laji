/** One-line sub-agent handoff preview on delegate cards (readable contrast, optional 结论 label). */

const OUTCOME_LABEL_RE =
  /^\*{0,2}(结论|概要|摘要|总结|Summary|Conclusion)\*{0,2}\s*[—\-:：]\s*(.+)$/i;

export function SubagentDelegateOutcomeLine({ text }: { text: string }) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = OUTCOME_LABEL_RE.exec(trimmed);
  if (match) {
    return (
      <p className="subagent-card-outcome">
        <strong>{match[1]}</strong> — {match[2]}
      </p>
    );
  }
  return <p className="subagent-card-outcome">{trimmed}</p>;
}
