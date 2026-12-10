import { createContext, useContext, type ReactNode } from "react";

export interface MarkdownLabels {
  copy: string;
  copied: string;
  copyFailed: string;
  flow: string;
  line: (line: number) => string;
  lines: (start: number, end: number) => string;
  loading: string;
  rendering: string;
  expand: string;
  collapse: string;
  /** Code fence footer, mirroring the diff "查看更多（再显示 N 行）" bar. */
  codeViewMore: string;
  codeShowMore: (lines: number) => string;
  fullscreen: string;
  exitFullscreen: string;
  dblclickFullscreen: string;
  zoomToolbar: string;
  zoomIn: string;
  zoomOut: string;
  zoomReset: string;
  zoomFit: string;
  zoomHint: string;
  showSource: string;
  openExternal: string;
  image: string;
  video: string;
  mermaidDiagram: string;
  mermaidError: (detail: string) => string;
  imageFailed: (src: string) => string;
  imageLocalUnavailable: (path: string) => string;
  videoFailed: (src: string) => string;
  webpageBlocked: string;
  prototypeUnavailable: string;
}

export const defaultMarkdownLabels: MarkdownLabels = {
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Copy failed",
  flow: "Flow",
  line: (line) => `Line ${line}`,
  lines: (start, end) => `Lines ${start}–${end}`,
  loading: "Loading…",
  rendering: "Rendering…",
  expand: "Expand",
  collapse: "Collapse",
  codeViewMore: "View more",
  codeShowMore: (lines) => `Show ${lines} more lines`,
  fullscreen: "Fullscreen",
  exitFullscreen: "Exit fullscreen",
  dblclickFullscreen: "Double-click for fullscreen",
  zoomToolbar: "Zoom controls",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  zoomReset: "100%",
  zoomFit: "Fit",
  zoomHint: "Scroll to zoom · Drag to pan · Double-click to reset",
  showSource: "Source",
  openExternal: "Open",
  image: "Image",
  video: "Video",
  mermaidDiagram: "Diagram",
  mermaidError: (detail) => `Diagram error: ${detail}`,
  imageFailed: (src) => `Cannot load image: ${src}`,
  imageLocalUnavailable: (path) => `Local file preview unavailable: ${path}`,
  videoFailed: (src) => `Cannot load video: ${src}`,
  webpageBlocked: "This site cannot be embedded. Open it externally.",
  prototypeUnavailable: "Prototype preview unavailable.",
};

const MarkdownLabelsContext = createContext<MarkdownLabels>(defaultMarkdownLabels);

export function MarkdownLabelsProvider({ labels, children }: { labels?: Partial<MarkdownLabels>; children: ReactNode }) {
  const merged = labels ? { ...defaultMarkdownLabels, ...labels } : defaultMarkdownLabels;
  return <MarkdownLabelsContext.Provider value={merged}>{children}</MarkdownLabelsContext.Provider>;
}

export function useMarkdownLabels(): MarkdownLabels {
  return useContext(MarkdownLabelsContext);
}
