/** Data model shared by all Markdown renderer implementations. */

export type RichContentKind = "code" | "citation" | "flow" | "mermaid" | "image" | "webpage" | "video" | "prototype" | "carousel" | "widget";

export type TextPart = { kind: "markdown"; text: string } | { kind: "rich"; block: RichContentBlock };

export type MarkdownSegment =
  | { kind: "text"; parts: TextPart[] }
  | { kind: "fence"; lang: string; text: string; closed: boolean; block: RichContentBlock | null };

export interface RichContentBlockBase {
  id: string;
  kind: RichContentKind;
}

export interface CodeRichBlock extends RichContentBlockBase {
  kind: "code";
  language: string;
  text: string;
}

export interface CitationRichBlock extends RichContentBlockBase {
  kind: "citation";
  startLine: number;
  endLine: number;
  filePath: string;
  text: string;
}

export interface FlowRichBlock extends RichContentBlockBase {
  kind: "flow";
  text: string;
}

export interface MermaidRichBlock extends RichContentBlockBase {
  kind: "mermaid";
  text: string;
}

export interface ImageRichBlock extends RichContentBlockBase {
  kind: "image";
  src: string;
  alt: string;
}

export interface WebPageRichBlock extends RichContentBlockBase {
  kind: "webpage";
  url: string;
  title?: string;
}

export interface VideoRichBlock extends RichContentBlockBase {
  kind: "video";
  src: string;
  title?: string;
}

export interface PrototypeRichBlock extends RichContentBlockBase {
  kind: "prototype";
  path: string;
}

export interface CarouselRichBlock extends RichContentBlockBase {
  kind: "carousel";
  slides: readonly string[];
}

export interface WidgetRichBlock extends RichContentBlockBase {
  kind: "widget";
  html: string;
  title?: string;
}

export type RichContentBlock =
  | CodeRichBlock
  | CitationRichBlock
  | FlowRichBlock
  | MermaidRichBlock
  | ImageRichBlock
  | WebPageRichBlock
  | VideoRichBlock
  | PrototypeRichBlock
  | CarouselRichBlock
  | WidgetRichBlock;

export type LoadMediaFn = (path: string) => Promise<string | null>;

export type ResolvedMarkdownFileLink = {
  reference: string;
  absolutePath: string;
};

/**
 * `scope` identifies the workspace *and* the conversation: short references resolve
 * differently in two chats of one workspace, so a renderer may reuse a cached answer only
 * within the same scope.
 */
export type ResolveMarkdownFileLinks = ((paths: string[], options?: { exact?: boolean }) => Promise<ResolvedMarkdownFileLink[]>) & {
  scope?: string;
};

/** Session Markdown surfaces — one engine, different pipeline presets. */
export type RenderProfile = "answer" | "interim" | "thought" | "plain";

export interface RenderCapabilities {
  version: string;
  blockKinds: readonly RichContentKind[];
  streaming: { incremental: boolean; previewMermaid: boolean };
}

export interface PrepareOptions {
  profile: RenderProfile;
  streaming: boolean;
  locale?: string;
}

/** Pipeline output; SSOT for segment structure and copy text. */
export interface MarkdownDocument {
  source: string;
  profile: RenderProfile;
  segments: readonly MarkdownSegment[];
  copyText: string;
}

export interface MarkdownViewProps {
  document: MarkdownDocument;
  streaming?: boolean;
  loadMedia?: LoadMediaFn;
  onOpenFile?: (path: string, line?: number, endLine?: number, openMode?: "file") => void;
  onOpenExternal?: (url: string) => void;
  /** Right-click on a code fence (plain code block, not a file citation). */
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
}
