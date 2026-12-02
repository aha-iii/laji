import type { ComponentType } from "react";

import type {
  LoadMediaFn,
  MarkdownSegment,
  RenderProfile,
  RichContentBlock,
  RichContentKind,
  TextPart,
} from "@laji/markdown-contract";

export type {
  CitationRichBlock,
  CodeRichBlock,
  FlowRichBlock,
  ImageRichBlock,
  LoadMediaFn,
  MarkdownSegment,
  MermaidRichBlock,
  RenderProfile,
  RichContentBlock,
  RichContentKind,
  TextPart,
  VideoRichBlock,
  WebPageRichBlock,
} from "@laji/markdown-contract";

export interface RichContentRenderProps<T extends RichContentBlock = RichContentBlock> {
  block: T;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
  streaming?: boolean;
}

export interface RichContentContext {
  copyLabel: string;
  streaming: boolean;
}

/** One pluggable handler per rich block kind (or code-block language family). */
export interface RichContentHandler<T extends RichContentBlock = RichContentBlock> {
  readonly kind: T["kind"];
  matchCodeBlock?(lang: string): boolean;
  matchMediaSrc?(src: string): boolean;
  createFromCodeBlock?(text: string, lang: string, id: string): T | null;
  createFromMediaSrc?(src: string, alt: string, id: string): T | null;
  Component: ComponentType<RichContentRenderProps<T>>;
}
