/** Max visible characters in compact subtask row labels (tooltip may show more). */
export const SUBTASK_ROW_TITLE_MAX = 80;

/** Sub-agent modal user bubble — show full task text, not row/card truncation. */
export const SUBTASK_MODAL_PROMPT_MAX = 8000;

/** Full task text for sub-agent modal / RunMeta.prompt (extract goal, no row truncation). */
export function subtaskModalPrompt(task: string): string {
  return subtaskDisplayTitle(task, SUBTASK_MODAL_PROMPT_MAX);
}

/** Max visible characters for the delegate block summary line above subtask rows. */
export const SUBTASK_BLOCK_SUMMARY_MAX = 120;

/** One-line summary for the delegate block header (first sentence / line, truncated). */
export function subtaskBlockSummary(task: string, maxLen = SUBTASK_BLOCK_SUMMARY_MAX): string {
  const normalized = subtaskDisplayTitle(task, maxLen * 3);
  const firstLine = normalized.split("\n")[0]?.trim() ?? normalized;
  const firstSentence = firstLine.split(/[。！？.!?]/)[0]?.trim();
  const line = firstSentence && firstSentence.length >= 8 ? firstSentence : firstLine;
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1)}…`;
}

/** Max characters for delegate card outcome preview (last assistant message). */
export const SUBTASK_OUTCOME_PREVIEW_MAX = 160;

/** One readable line for cards — skip markdown tables / pipe rows. */
function compactAssistantPreviewLine(raw: string): string {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^\|.+\|$/.test(t)) continue;
    if (/^[\|\s\-:]+$/.test(t)) continue;
    return t.replace(/\s+/g, " ").trim();
  }
  return raw.replace(/\s+/g, " ").trim();
}

/** Last non-empty assistant message on a child run, one line for delegate card outcome row. */
export function subtaskOutcomePreview(
  items: readonly { kind: string; text?: string }[],
  maxLen: number = SUBTASK_OUTCOME_PREVIEW_MAX,
): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const row = items[i]!;
    if (row.kind !== "assistant") continue;
    const raw = row.text?.trim() ?? "";
    if (!raw) continue;
    const one = compactAssistantPreviewLine(raw);
    if (!one) continue;
    return one.length > maxLen ? `${one.slice(0, maxLen - 1)}…` : one;
  }
  return undefined;
}

/** Prefer handoff JSON `goal` over raw spawn payload for subtask row / modal titles. */
export function subtaskDisplayTitle(task: string, maxLen: number = 160): string {
  const trimmed = task.trim();
  if (!trimmed.startsWith("{")) return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { goal?: string };
    const goal = typeof parsed.goal === "string" ? parsed.goal.trim() : "";
    if (goal) return goal.length > maxLen ? `${goal.slice(0, maxLen - 1)}…` : goal;
  } catch {
    /* not JSON */
  }
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}
