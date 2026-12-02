import type { ComponentType } from "react";

import type {
  MarkdownDocument,
  MarkdownViewProps,
  PrepareOptions,
  RenderCapabilities,
} from "./types";

/** UI ↔ implementation seam. Replace `@laji/markdown-render` without touching `@laji/ui`. */
export interface MarkdownRendererPort {
  readonly id: string;
  readonly capabilities: RenderCapabilities;

  prepare(source: string, opts: PrepareOptions): MarkdownDocument;

  MarkdownView: ComponentType<MarkdownViewProps>;
}
