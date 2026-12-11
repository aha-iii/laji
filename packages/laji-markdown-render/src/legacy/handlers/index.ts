import { CarouselBlockView } from "../components/CarouselBlockView";
import { CitationCodeBlockView } from "../components/CitationCodeBlockView";
import { CodeBlockView } from "../components/CodeBlockView";
import { FlowBlockView } from "../components/FlowBlockView";
import { ImageBlockView } from "../components/ImageBlockView";
import { MermaidBlockView } from "../components/MermaidBlockView";
import { PrototypeBlockView } from "../components/PrototypeBlockView";
import { VideoBlockView } from "../components/VideoBlockView";
import { WebPageBlockView } from "../components/WebPageBlockView";
import { WidgetBlockView } from "../components/WidgetBlockView";
import { parseCitationLang } from "../parse-citation";
import { looksLikeArrowPill, looksLikeFlowCompare, looksLikeFlowText, looksLikeTextTree } from "../parse-flow";
import { shouldTreatFenceAsTable } from "../repair-markdown";
import type { RichContentHandler } from "../types";
import { firstUrlLine, isVideoSrc, safeExternalUrl } from "../resolve-media";

export const citationHandler: RichContentHandler = {
  kind: "citation",
  matchCodeBlock(lang) {
    return parseCitationLang(lang) !== null;
  },
  createFromCodeBlock(text, lang, id) {
    const cite = parseCitationLang(lang);
    if (!cite) return null;
    return { kind: "citation", id, ...cite, text };
  },
  Component: CitationCodeBlockView,
} as RichContentHandler;

export const flowHandler: RichContentHandler = {
  kind: "flow",
  matchCodeBlock(lang) {
    const t = lang.trim().toLowerCase();
    return t === "flow" || t === "" || t === "text" || t === "plaintext";
  },
  createFromCodeBlock(text, lang, id) {
    if (shouldTreatFenceAsTable(text)) return null;
    if (looksLikeTextTree(text)) return null;
    const t = lang.trim().toLowerCase();
    if (t === "flow") return { kind: "flow", id, text };
    if (looksLikeFlowCompare(text)) return { kind: "flow", id, text };
    if (looksLikeArrowPill(text)) return { kind: "flow", id, text };
    if (looksLikeFlowText(text)) return { kind: "flow", id, text };
    return null;
  },
  Component: FlowBlockView,
} as RichContentHandler;

export const codeBlockHandler: RichContentHandler = {
  kind: "code",
  matchCodeBlock: () => true,
  createFromCodeBlock(text, lang, id) {
    if (shouldTreatFenceAsTable(text)) return null;
    return { kind: "code", id, language: lang.trim() || "text", text };
  },
  Component: CodeBlockView,
} as RichContentHandler;

export const mermaidHandler: RichContentHandler = {
  kind: "mermaid",
  matchCodeBlock(lang) {
    return lang.trim().toLowerCase() === "mermaid";
  },
  createFromCodeBlock(text, _lang, id) {
    return { kind: "mermaid", id, text: text.trimEnd() };
  },
  Component: MermaidBlockView,
} as RichContentHandler;

export const webpageHandler: RichContentHandler = {
  kind: "webpage",
  matchCodeBlock(lang) {
    const t = lang.trim().toLowerCase();
    return t === "webpage" || t === "web" || t === "iframe" || t === "url";
  },
  createFromCodeBlock(text, _lang, id) {
    const url = safeExternalUrl(firstUrlLine(text));
    if (!url) return null;
    return { kind: "webpage", id, url };
  },
  Component: WebPageBlockView,
} as RichContentHandler;

export const carouselHandler: RichContentHandler = {
  kind: "carousel",
  matchCodeBlock: (lang) => lang.trim().toLowerCase() === "carousel",
  createFromCodeBlock(text, _lang, id) {
    const slides = text
      .split(/^[ \t]*<!--\s*slide\s*-->[ \t]*$/gim)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (slides.length === 0) return null;
    return { kind: "carousel", id, slides };
  },
  Component: CarouselBlockView,
} as RichContentHandler;

export const widgetHandler: RichContentHandler = {
  kind: "widget",
  matchCodeBlock(lang) {
    const t = lang.trim().toLowerCase();
    return t === "widget" || t === "html-widget" || t === "generative-ui";
  },
  createFromCodeBlock(text, _lang, id) {
    const html = text.trim();
    if (!html) return null;
    return { kind: "widget", id, html };
  },
  Component: WidgetBlockView,
} as RichContentHandler;

export const prototypeHandler: RichContentHandler = {
  kind: "prototype",
  matchCodeBlock: (lang) => lang.trim().toLowerCase() === "prototype",
  createFromCodeBlock(text, _lang, id) {
    const path = text.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!/\.html?$/i.test(path) || /[:\x00-\x1f]/.test(path)) return null;
    if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
    return { kind: "prototype", id, path };
  },
  Component: PrototypeBlockView,
} as RichContentHandler;

export const videoHandler: RichContentHandler = {
  kind: "video",
  matchCodeBlock(lang) {
    const t = lang.trim().toLowerCase();
    return t === "video" || t === "mp4";
  },
  matchMediaSrc(src) {
    return isVideoSrc(src);
  },
  createFromCodeBlock(text, _lang, id) {
    const line = firstUrlLine(text);
    const url = safeExternalUrl(line) ?? line.trim();
    if (url === "") return null;
    return { kind: "video", id, src: url };
  },
  createFromMediaSrc(src, alt, id) {
    return { kind: "video", id, src, title: alt || undefined };
  },
  Component: VideoBlockView,
} as RichContentHandler;

export const imageHandler: RichContentHandler = {
  kind: "image",
  matchMediaSrc(src) {
    return !isVideoSrc(src);
  },
  createFromMediaSrc(src, alt, id) {
    return { kind: "image", id, src, alt };
  },
  Component: ImageBlockView,
} as RichContentHandler;

/** Built-in handlers; register in priority order (specific before generic). */
export const builtinHandlers: RichContentHandler[] = [
  citationHandler,
  flowHandler,
  mermaidHandler,
  carouselHandler,
  widgetHandler,
  prototypeHandler,
  webpageHandler,
  videoHandler,
  imageHandler,
  codeBlockHandler,
];
