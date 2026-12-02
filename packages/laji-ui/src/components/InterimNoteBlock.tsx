import { Markdown } from "./Markdown";

interface Props {
  text: string;
  live: boolean;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
}

/** Strip trailing blank lines so marked does not emit spacer `<p>` nodes in the note body. */
function normalizeNoteDisplayText(text: string): string {
  return text
    .trim()
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * Interim assistant prose between tools — mid-run narration. Doubles as the summary of the batch it
 * heads: `StreamBatchFold` shows its opening sentence in the fold row and renders the full
 * paragraph as the first thing inside.
 *
 * When the run ends and this prose IS the final answer, the stream copy is dropped in favour of
 * the answer bubble (`omitFinalAssistant`) — the text is never duplicated, only relocated.
 */
export function InterimNoteBlock({ text, live, onOpenFile }: Props) {
  const trimmed = normalizeNoteDisplayText(text);
  if (!trimmed) return null;

  return (
    <div className={["activity-stream-note", "note-flat", live ? "live" : ""].filter(Boolean).join(" ")}>
      <div className="activity-stream-note-body">
        <Markdown text={trimmed} profile="thought" streaming={live} onOpenFile={onOpenFile} />
      </div>
    </div>
  );
}
