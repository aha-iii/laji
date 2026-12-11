export { createDefaultMarkdownRenderer } from "./create-default-renderer";
export { prepareMarkdownDocument } from "./prepare-document";
export { DefaultMarkdownView } from "./DefaultMarkdownView";
export { MarkdownLabelsProvider, useMarkdownLabels, defaultMarkdownLabels } from "./labels-context";
export type { MarkdownLabels } from "./labels-context";
export { PrototypePreviewContext, PrototypeActionContext } from "./prototype-preview";
export type { PrototypeActionPayload } from "./prototype-preview";
export { MarkdownFileLinksContext } from "./file-links";
export { MarkdownWebLinksContext } from "./web-links";

export { RichContentRegistry } from "./legacy/registry";
export { createDefaultRegistry, defaultRichContentRegistry } from "./legacy/default-registry";
export {
  splitMarkdownSegments,
  parseTextWithInlineMedia,
  nextRichId,
  resetRichIdSeq,
  stableFenceBlockId,
} from "./legacy/segments";
export { renderMarkdownHtml, COPY_LABEL_TOKEN } from "./legacy/pipeline";
export { normalizeAssistantAnswer, stripMidRunReportSkeleton } from "./legacy/normalize-assistant-answer";
export { enhanceMarkdownSections } from "./legacy/enhance-markdown-sections";
export { enhanceMarkdownFileChips } from "./legacy/enhance-markdown-file-chips";
export {
  repairMarkdownForRender,
  looksLikeMarkdownTableBody,
  consolidatePipeTables,
  removeBlankLinesInsideTables,
  unwrapTableCodeFences,
  unwrapProseMarkdownCodeFences,
  fenceBodyLooksLikeEmbeddedMarkdown,
  removeStrayFenceOpenBeforeMarkdown,
} from "./legacy/repair-markdown";
export * from "./legacy/resolve-media";
export { RichMarkdown } from "./legacy/components/RichMarkdown";
export { builtinHandlers } from "./legacy/handlers";
export {
  looksLikeFlowText,
  looksLikeArrowPill,
  looksLikeFlowCompare,
  looksLikeTextTree,
  parseFlowSteps,
  detectFlowLayout,
  arrowPillLines,
  parseFlowCompare,
  splitArrowChain,
  splitFlowInline,
} from "./legacy/parse-flow";
export { parseCitationLang } from "./legacy/parse-citation";
export {
  decodeFileLinkHref,
  decodeFileLinkLines,
  linkifyFilePaths,
  looksLikeFilePath,
  splitPathLineSuffix,
} from "./legacy/linkify-paths";
export { enhanceMarkdownTables } from "./legacy/enhance-markdown-tables";
export { fileIconKindFromPath, fileIconLabel } from "./legacy/file-icon-kind";
export {
  mermaidRenderCandidates,
  stripBackticksInsideQuotes,
} from "./legacy/repair-mermaid-source";
export { repairCjkEmphasis } from "./legacy/repair-cjk-emphasis";
export {
  computeMermaidDisplaySize,
  fitMermaidSvgToContainer,
  normalizeMermaidSvgForInline,
} from "./legacy/components/MermaidBlockView";

export type {
  RichContentBlock,
  RichContentHandler,
  RichContentKind,
  MarkdownSegment,
  LoadMediaFn,
} from "./legacy/types";
