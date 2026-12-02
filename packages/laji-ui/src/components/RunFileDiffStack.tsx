import { useMemo } from "react";

import type { RunItem } from "@laji/client-core/shared/model";
import { collectWriteToolEntries } from "../collect-write-tools";
import { useT } from "../i18n";
import { FileChangeCard } from "./FileChangeCard";

interface Props {
  items: RunItem[];
  onOpenFile(path: string): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
}

/** Cursor-style stacked inline diffs for all files touched in the run. */
export function RunFileDiffStack({ items, onOpenFile, onOpenDiff }: Props) {
  const t = useT();
  const entries = useMemo(() => collectWriteToolEntries(items), [items]);

  if (entries.length === 0) return null;

  return (
    <section className="run-file-diff-stack" aria-label={t("files.changed")}>
      {entries.map((entry) => (
        <FileChangeCard
          key={`${entry.path}:${entry.callId}`}
          path={entry.path}
          toolName={entry.toolName}
          argumentsJson={entry.argumentsJson}
          approvalPreview={entry.approvalPreview}
          output={entry.output}
          writePreview={entry.writePreview}
          failed={entry.failed}
          callId={entry.callId}
          onOpenFile={onOpenFile}
          onOpenDiff={onOpenDiff}
        />
      ))}
    </section>
  );
}
