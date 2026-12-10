import type { MarkdownLabels } from "@laji/markdown-render";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** Map @laji/ui i18n keys to markdown-render label bundle. */
export function markdownLabelsFromT(t: TFn): Partial<MarkdownLabels> {
  return {
    copy: t("md.copy"),
    copied: t("md.copied"),
    copyFailed: t("md.copyFailed"),
    flow: t("md.flow"),
    line: (line) => t("md.line", { line }),
    lines: (start, end) => t("md.lines", { start, end }),
    loading: t("rc.loading"),
    rendering: t("rc.rendering"),
    expand: t("rc.expand"),
    collapse: t("rc.collapse"),
    codeViewMore: t("diff.viewMore"),
    // Mirror the diff footer bar exactly, including its plural key split.
    codeShowMore: (lines) => t(lines === 1 ? "diff.showMore.one" : "diff.showMore.other", { n: lines }),
    fullscreen: t("rc.fullscreen"),
    exitFullscreen: t("rc.exitFullscreen"),
    dblclickFullscreen: t("rc.dblclickFullscreen"),
    zoomToolbar: t("rc.zoomToolbar"),
    zoomIn: t("rc.zoomIn"),
    zoomOut: t("rc.zoomOut"),
    zoomReset: t("rc.zoomReset"),
    zoomFit: t("rc.zoomFit"),
    zoomHint: t("rc.zoomHint"),
    showSource: t("rc.showSource"),
    openExternal: t("rc.openExternal"),
    image: t("rc.image"),
    video: t("rc.video"),
    mermaidDiagram: t("rc.mermaid.diagram"),
    mermaidError: (detail) => t("rc.mermaid.error", { detail }),
    imageFailed: (src) => t("rc.image.failed", { src }),
    imageLocalUnavailable: (path) => t("rc.image.localUnavailable", { path }),
    videoFailed: (src) => t("rc.video.failed", { src }),
    webpageBlocked: t("rc.webpage.blocked"),
    prototypeUnavailable: t("rc.prototype.unavailable"),
  };
}
