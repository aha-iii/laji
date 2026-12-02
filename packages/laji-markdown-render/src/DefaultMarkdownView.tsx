import type { MarkdownViewProps } from "@laji/markdown-contract";

import { RichMarkdown } from "./legacy/components/RichMarkdown";
import { createDefaultRegistry } from "./legacy/default-registry";

const defaultRegistry = createDefaultRegistry();

/** Renders a prepared MarkdownDocument via the legacy rich pipeline. */
export function DefaultMarkdownView({
  document,
  streaming = false,
  loadMedia,
  onOpenExternal,
  onOpenFile,
  onCodeContextMenu,
}: MarkdownViewProps) {
  return (
    <RichMarkdown
      text={document.source}
      profile={document.profile}
      segments={document.segments}
      streaming={streaming}
      registry={defaultRegistry}
      loadMedia={loadMedia}
      onOpenExternal={onOpenExternal}
      onOpenFile={onOpenFile}
      onCodeContextMenu={onCodeContextMenu}
    />
  );
}
