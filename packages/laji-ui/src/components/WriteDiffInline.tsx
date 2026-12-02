import { toolTargetPath } from "@laji/client-core/shared/args";
import { FileChangeCard } from "./FileChangeCard";

interface Props {
  toolName: string;
  argumentsJson: string;
  preview: string;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  callId: string;
  onOpenFile(path: string): void;
}

/** Inline file change card under a write tool (Auto mode or output-only preview). */
export function WriteDiffInline({ toolName, argumentsJson, preview, onOpenDiff, callId, onOpenFile }: Props) {
  const path = toolTargetPath(toolName, argumentsJson);
  if (!path) return null;
  return (
    <FileChangeCard
      path={path}
      toolName={toolName}
      argumentsJson={argumentsJson}
      approvalPreview={preview}
      callId={callId}
      onOpenFile={onOpenFile}
      onOpenDiff={onOpenDiff}
    />
  );
}
