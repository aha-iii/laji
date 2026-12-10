import type { RichContentBlock, LoadMediaFn, RichContentRenderProps } from "../types";
import type { RichContentRegistry } from "../registry";

interface Props {
  block: RichContentBlock;
  registry: RichContentRegistry;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: RichContentRenderProps["onOpenFile"];
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
  streaming?: boolean;
}

/** Dispatch a rich block to its registered handler component. */
export function RichBlockView({ block, registry, loadMedia, onOpenExternal, onOpenFile, onCodeContextMenu, streaming }: Props) {
  const Component = registry.componentFor(block);
  if (!Component) return null;
  return (
    <Component
      block={block}
      loadMedia={loadMedia}
      onOpenExternal={onOpenExternal}
      onOpenFile={onOpenFile}
      onCodeContextMenu={onCodeContextMenu}
      streaming={streaming}
    />
  );
}
