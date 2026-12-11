import mermaid from "mermaid";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { useMarkdownLabels } from "../../labels-context";
import type { MermaidRichBlock, RichContentRenderProps } from "../types";
import { CodeBlockView } from "./CodeBlockView";
import { RichMediaFrame } from "./RichMediaFrame";
import { RichMediaZoomCanvas } from "./RichMediaZoomCanvas";
import { mermaidRenderCandidates } from "../repair-mermaid-source";

function ensureMermaid(): void {
  mermaid.initialize({
    startOnLoad: false,
    theme: "neutral",
    securityLevel: "strict",
    fontFamily: "var(--laji-font-family, system-ui, sans-serif)",
    themeVariables: {
      fontSize: "14px",
      actorLineColor: "var(--nv-border, #ccc)",
    },
    flowchart: {
      useMaxWidth: true,
      htmlLabels: true,
      nodeSpacing: 14,
      rankSpacing: 22,
      padding: 8,
      diagramPadding: 8,
    },
    sequence: {
      useMaxWidth: false,
      diagramMarginX: 8,
      diagramMarginY: 8,
      actorMargin: 28,
      boxMargin: 4,
      boxTextMargin: 4,
      noteMargin: 4,
      messageMargin: 22,
    },
    er: {
      useMaxWidth: false,
    },
  });
}

/** Drop fixed width/height so chat fit logic or CSS can scale the diagram. */
export function normalizeMermaidSvgForInline(svg: string): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const cleaned = attrs
      .replace(/\swidth="[^"]*"/gi, "")
      .replace(/\sheight="[^"]*"/gi, "")
      .replace(/\sstyle="[^"]*"/gi, "");
    return `<svg${cleaned} style="display:block;margin:0 auto;max-width:100%;height:auto" preserveAspectRatio="xMidYMid meet">`;
  });
}

function readSvgExtent(svg: SVGSVGElement): { w: number; h: number } {
  const vb = svg.viewBox?.baseVal;
  let w = vb?.width ?? 0;
  let h = vb?.height ?? 0;
  if (w <= 0 || h <= 0) {
    const parts = svg.getAttribute("viewBox")?.trim().split(/\s+/).map(Number);
    if (parts && parts.length >= 4) {
      w = parts[2] ?? 0;
      h = parts[3] ?? 0;
    }
  }
  if (w <= 0 || h <= 0) {
    const aw = svg.getAttribute("width") ?? "";
    const ah = svg.getAttribute("height") ?? "";
    if (!aw.includes("%") && !ah.includes("%")) {
      w = Number.parseFloat(aw) || w;
      h = Number.parseFloat(ah) || h;
    }
  }
  if (w <= 0 || h <= 0) {
    try {
      const box = svg.getBBox();
      if (box.width > 0 && box.height > 0) {
        w = box.width;
        h = box.height;
      }
    } catch {
      /* not laid out yet */
    }
  }
  return { w, h };
}

function readCssPx(value: string): number | null {
  if (!value || value === "none") return null;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readCssVarNumber(el: HTMLElement, name: string): number | null {
  const raw = getComputedStyle(el).getPropertyValue(name).trim();
  if (!raw) return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export type MermaidFitMode = "contain" | "width-first" | "fit-down";

/** Fit diagram inside container width and optional max-height (uniform scale). */
export function computeMermaidDisplaySize(
  viewBoxWidth: number,
  viewBoxHeight: number,
  containerWidth: number,
  maxHeight: number | null = null,
  mode: MermaidFitMode = "contain",
): { width: number; height: number | null } {
  if (containerWidth <= 0) {
    return { width: 0, height: null };
  }
  if (viewBoxWidth > 0 && viewBoxHeight > 0) {
    const scaleW = containerWidth / viewBoxWidth;
    if (mode === "width-first") {
      let scale = scaleW;
      let width = containerWidth;
      let height = viewBoxHeight * scale;
      if (maxHeight != null && maxHeight > 0 && height > maxHeight) {
        scale = maxHeight / viewBoxHeight;
        width = viewBoxWidth * scale;
        height = maxHeight;
      }
      return { width, height };
    }
    const scaleH = maxHeight != null && maxHeight > 0 ? maxHeight / viewBoxHeight : scaleW;
    let scale = Math.min(scaleW, scaleH);
    if (mode === "fit-down") {
      scale = Math.min(scale, 1);
    }
    return {
      width: viewBoxWidth * scale,
      height: viewBoxHeight * scale,
    };
  }
  return { width: containerWidth, height: null };
}

function shouldSkipMermaidShape(el: Element): boolean {
  if (el.classList.contains("background")) return true;
  if (el.tagName === "rect") {
    const w = el.getAttribute("width") ?? "";
    const h = el.getAttribute("height") ?? "";
    if (w.includes("%") || h.includes("%")) return true;
    const nw = Number.parseFloat(w);
    const nh = Number.parseFloat(h);
    if (Number.isFinite(nw) && nw > 2400) return true;
    if (Number.isFinite(nh) && nh > 2400) return true;
  }
  return false;
}

const MERMAID_CONTENT_SELECTORS = [
  ".node",
  ".cluster",
  ".nodes .node",
  ".edgePaths path",
  ".edgePaths .path",
  ".edgePath",
  ".flowchart-link",
  ".edgeLabel",
  ".label",
  ".actor",
  ".actor-box",
  ".actor-line",
  "line.messageLine0",
  "line.messageLine1",
  ".messageText",
  ".note",
  ".loopLine",
  ".sequenceNumber",
  "text",
].join(", ");

function collectMermaidNodeGroupBounds(svg: SVGSVGElement, rects: DOMRect[]): void {
  svg.querySelectorAll("g.node, g.cluster, g.subgraph, g.er.entityBox").forEach((el) => {
    if (!(el instanceof SVGGraphicsElement)) return;
    const b = viewportBox(el);
    if (!b) return;
    rects.push(b);
  });
}

/**
 * `getBBox()` is in the element's own coordinate system: a transformed `g.node` reports a box
 * around the origin instead of where it is drawn. Map it into the viewport (viewBox) space with
 * the element's CTM — otherwise `unionSvgBounds` mixes two coordinate spaces and
 * `tightenMermaidSvgViewBox` rewrites a correct mermaid viewBox with a window that crops live
 * nodes away (wide LR flowcharts lost their right column and bottom row).
 */
function viewportBox(el: SVGGraphicsElement): DOMRect | null {
  let b: DOMRect;
  try {
    b = el.getBBox();
  } catch {
    return null;
  }
  if (!(b.width >= 2) || !(b.height >= 2) || !Number.isFinite(b.width) || !Number.isFinite(b.height)) {
    return null;
  }
  const m = el.getCTM();
  if (!m) return b;
  const pts: Array<[number, number]> = [
    [b.x, b.y],
    [b.x + b.width, b.y],
    [b.x, b.y + b.height],
    [b.x + b.width, b.y + b.height],
  ];
  const xs = pts.map(([x, y]) => m.a * x + m.c * y + m.e);
  const ys = pts.map(([x, y]) => m.b * x + m.d * y + m.f);
  const x1 = Math.min(...xs);
  const y1 = Math.min(...ys);
  return new DOMRect(x1, y1, Math.max(...xs) - x1, Math.max(...ys) - y1);
}

function unionSvgBounds(svg: SVGSVGElement): DOMRect | null {
  const extent = readSvgExtent(svg);
  const viewArea = extent.w > 0 && extent.h > 0 ? extent.w * extent.h : Number.POSITIVE_INFINITY;
  const rects: DOMRect[] = [];
  collectMermaidNodeGroupBounds(svg, rects);
  const collect = (el: Element) => {
    if (!(el instanceof SVGGraphicsElement)) return;
    if (shouldSkipMermaidShape(el)) return;
    if (el.tagName === "foreignObject") {
      // htmlLabels: a single FO can dwarf the diagram and break viewBox crop. Its getBBox is
      // empty in Chromium anyway; the node box that holds it is measured above.
      return;
    }
    const b = viewportBox(el);
    if (!b) return;
    // Full-canvas backdrop. Drop it so the viewBox can shrink to the drawing.
    if (b.width * b.height > viewArea * 0.72) return;
    rects.push(b);
  };
  svg.querySelectorAll(MERMAID_CONTENT_SELECTORS).forEach(collect);
  if (rects.length === 0) {
    svg
      .querySelectorAll("foreignObject, path, circle, ellipse, line, polyline, polygon, text")
      .forEach(collect);
  }
  if (rects.length === 0) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const r of rects) {
    x1 = Math.min(x1, r.x);
    y1 = Math.min(y1, r.y);
    x2 = Math.max(x2, r.x + r.width);
    y2 = Math.max(y2, r.y + r.height);
  }
  if (!Number.isFinite(x1) || x2 <= x1 || y2 <= y1) return null;
  return new DOMRect(x1, y1, x2 - x1, y2 - y1);
}

/** Mermaid often emits a huge viewBox; crop to content so chat fit does not shrink the graphic. */
export function tightenMermaidSvgViewBox(svg: SVGSVGElement, padding = 10): boolean {
  try {
    // Sequence diagrams already compute tight participant/message margins;
    // cropping via getBBox() can clip wide participant boxes or arrow labels.
    if (svg.querySelector(".actor, .actor-line")) {
      return false;
    }
    const before = readSvgExtent(svg);
    const box = unionSvgBounds(svg);
    if (!box || box.width < 8 || box.height < 8) {
      return false;
    }
    const areaBefore = before.w * before.h;
    const areaTight = box.width * box.height;
    // Sequence / multi-node: cropping to one actor then width-first upscale looks like a giant tile.
    if (areaBefore > 64 && areaTight < areaBefore * 0.18) {
      return false;
    }
    const pad = Math.max(6, padding);
    const cropW = box.width + pad * 2;
    const cropH = box.height + pad * 2;
    // htmlLabels / partial geometry: never crop away a large horizontal slice of the canvas.
    if (before.w > 48 && cropW < before.w * 0.9) {
      return false;
    }
    if (before.h > 48 && cropH < before.h * 0.9) {
      return false;
    }
    if (areaBefore > 64 && areaTight < areaBefore * 0.22) {
      return false;
    }
    svg.setAttribute("viewBox", `${box.x - pad} ${box.y - pad} ${cropW} ${cropH}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    return true;
  } catch {
    return false;
  }
}

function resolveMermaidContainerWidth(container: HTMLElement): number {
  const block = container.closest(".rc-block.rc-mermaid");
  const candidates = [container, block instanceof HTMLElement ? block : null, container.parentElement].filter(
    Boolean,
  ) as HTMLElement[];
  for (const el of candidates) {
    const w = el.clientWidth;
    if (w > 0) return w;
  }
  return 0;
}

function resolveMermaidMaxHeightPx(container: HTMLElement): number | null {
  const svg = container.querySelector("svg");
  if (!(svg instanceof SVGSVGElement)) return null;
  const px = readCssPx(getComputedStyle(svg).maxHeight);
  if (px != null) return px;
  if (container.closest(".assistant-answer")) return 480;
  return 520;
}

/** Chat mermaid: crop viewBox to ink, then scale to the card width (cap height). */
function fitChatMermaidSvg(container: HTMLElement, svg: SVGSVGElement): void {
  svg.removeAttribute("width");
  svg.removeAttribute("height");

  tightenMermaidSvgViewBox(svg);

  let { w: vbW, h: vbH } = readSvgExtent(svg);

  const style = getComputedStyle(container);
  const padX = (readCssPx(style.paddingLeft) ?? 0) + (readCssPx(style.paddingRight) ?? 0);
  let cw = Math.max(0, resolveMermaidContainerWidth(container) - padX);
  const maxH = resolveMermaidMaxHeightPx(container);

  if (cw <= 0 || vbW <= 0 || vbH <= 0) {
    svg.style.display = "block";
    svg.style.margin = "0 auto";
    svg.style.maxWidth = "100%";
    svg.style.width = "auto";
    svg.style.height = "auto";
    svg.style.transform = "";
    return;
  }

  // Chat: scale down to card width so wide LR flowcharts stay fully visible (height cap still applies).
  const { width, height } = computeMermaidDisplaySize(vbW, vbH, cw, maxH, "width-first");

  svg.style.display = "block";
  svg.style.margin = "0 auto";
  svg.style.boxSizing = "border-box";
  svg.style.transform = "";
  svg.style.transformOrigin = "";
  svg.style.maxWidth = "100%";
  svg.style.width = `${width}px`;
  svg.style.height = height != null ? `${height}px` : "auto";
  container.style.height = "";
  container.style.overflow = "";
}

/**
 * One-shot pixel sizing (tests / optional callers). Skips when dimensions unchanged
 * to avoid ResizeObserver feedback loops in DevTools.
 */
export function fitMermaidSvgToContainer(container: HTMLElement): void {
  const svg = container.querySelector("svg");
  if (!(svg instanceof SVGSVGElement)) return;

  svg.removeAttribute("width");
  svg.removeAttribute("height");

  tightenMermaidSvgViewBox(svg);

  let { w: vbW, h: vbH } = readSvgExtent(svg);

  const style = getComputedStyle(container);
  const padX = (readCssPx(style.paddingLeft) ?? 0) + (readCssPx(style.paddingRight) ?? 0);
  const padY = (readCssPx(style.paddingTop) ?? 0) + (readCssPx(style.paddingBottom) ?? 0);
  const fitScale = readCssVarNumber(container, "--rc-mermaid-fit-scale") ?? 1;
  let cw = Math.max(0, container.clientWidth - padX) * fitScale;
  const svgStyle = getComputedStyle(svg);
  const maxW = readCssPx(svgStyle.maxWidth);
  if (maxW != null) cw = Math.min(cw, maxW);
  let maxH = readCssPx(style.maxHeight);
  if (maxH == null) maxH = readCssPx(svgStyle.maxHeight);
  let availableH = maxH != null ? Math.max(0, maxH - padY) : null;
  if (availableH != null && fitScale !== 1) availableH *= fitScale;

  const inFullscreen = container.closest(".rc-fullscreen-body") != null;
  const chatMermaid =
    !inFullscreen &&
    (container.closest(".rc-block.rc-mermaid") != null || container.closest(".assistant-answer") != null);
  if (chatMermaid) {
    fitChatMermaidSvg(container, svg);
    return;
  }

  const fitMode: MermaidFitMode = "contain";

  if (cw <= 0 || vbW <= 0 || vbH <= 0) {
    svg.style.display = "block";
    svg.style.margin = "0 auto";
    svg.style.maxWidth = "100%";
    svg.style.width = "100%";
    svg.style.height = "auto";
    return;
  }

  let { width, height } = computeMermaidDisplaySize(vbW, vbH, cw, availableH, fitMode);
  if (availableH != null && height != null && height > availableH) {
    const shrink = availableH / height;
    width *= shrink;
    height = availableH;
  }
  const widthPx = `${width}px`;
  const heightPx = height != null ? `${height}px` : "auto";
  if (svg.style.width === widthPx && svg.style.height === heightPx) return;

  svg.style.display = "block";
  svg.style.margin = "0 auto";
  svg.style.maxWidth = "100%";
  svg.style.width = widthPx;
  svg.style.height = heightPx;
}

type MermaidSvgLayout = "css" | "fit-once";

function scheduleMermaidFit(host: HTMLElement, layout: MermaidSvgLayout): () => void {
  if (layout === "css") {
    const el = host.querySelector("svg");
    if (el instanceof SVGSVGElement) {
      el.style.width = "";
      el.style.height = "";
    }
    return () => {};
  }

  let raf = 0;
  let attempts = 0;
  const run = () => {
    fitMermaidSvgToContainer(host);
    attempts += 1;
    if (host.clientWidth <= 0 && attempts < 24) {
      raf = requestAnimationFrame(run);
    }
  };
  raf = requestAnimationFrame(run);

  let ro: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      fitMermaidSvgToContainer(host);
    });
    ro.observe(host);
    const block = host.closest(".rc-block");
    if (block instanceof HTMLElement) {
      ro.observe(block);
    }
  }

  for (const delay of [50, 200, 600]) {
    window.setTimeout(() => fitMermaidSvgToContainer(host), delay);
  }

  return () => {
    cancelAnimationFrame(raf);
    ro?.disconnect();
  };
}

/** Inline SVG host — avoid dangerouslySetInnerHTML on parent re-renders (prevents diagram flicker). */
function MermaidSvg({ svg, layout = "fit-once" }: { svg: string; layout?: MermaidSvgLayout }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const mountedSvg = useRef<string | null>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (mountedSvg.current !== svg) {
      host.innerHTML = svg;
      mountedSvg.current = svg;
      if (layout !== "css") {
        const el = host.querySelector("svg");
        if (el instanceof SVGSVGElement) {
          tightenMermaidSvgViewBox(el);
        }
      }
    }

    return scheduleMermaidFit(host, layout);
  }, [svg, layout]);

  return <div ref={hostRef} className="rc-mermaid-svg" />;
}

const MermaidBlockViewInner = ({ block, streaming }: RichContentRenderProps<MermaidRichBlock>) => {
  const labels = useMarkdownLabels();
  const reactId = useId().replace(/:/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    if (streaming || showSource) {
      setSvg(null);
      return;
    }
    let cancelled = false;
    ensureMermaid();
    const baseId = `mmd-${block.id}-${reactId}`;
    // Try the original source first; on failure retry repaired variants (e.g. a
    // backtick pair inside a quoted label combined with `<br/>` is a lexical error).
    const candidates = mermaidRenderCandidates(block.text);
    void (async () => {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < candidates.length; attempt++) {
        if (cancelled) return;
        try {
          const { svg: rendered } = await mermaid.render(`${baseId}-${attempt}`, candidates[attempt]!);
          if (!cancelled) {
            setSvg(normalizeMermaidSvgForInline(rendered));
            setError(null);
          }
          return;
        } catch (e) {
          lastError = e;
        }
      }
      if (!cancelled) {
        setSvg(null);
        setError(lastError instanceof Error ? lastError.message : String(lastError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [block.id, block.text, reactId, showSource, streaming]);

  if (streaming) {
    return (
      <RichMediaFrame label="" kind="mermaid" allowFullscreen={false}>
        <CodeBlockView block={{ kind: "code", id: block.id, language: "mermaid", text: block.text }} />
      </RichMediaFrame>
    );
  }

  if (showSource) {
    return (
      <RichMediaFrame
        label=""
        kind="mermaid"
        allowFullscreen={false}
        toolbarActions={[{ key: "diagram", label: labels.mermaidDiagram, onClick: () => setShowSource(false) }]}
      >
        <CodeBlockView block={{ kind: "code", id: block.id, language: "mermaid", text: block.text }} />
      </RichMediaFrame>
    );
  }

  if (error) {
    return (
      <RichMediaFrame
        label=""
        kind="mermaid"
        allowFullscreen={false}
        toolbarActions={[{ key: "source", label: labels.showSource, onClick: () => setShowSource(true) }]}
      >
        <div className="rc-error">{labels.mermaidError(error)}</div>
        <CodeBlockView block={{ kind: "code", id: block.id, language: "mermaid", text: block.text }} />
      </RichMediaFrame>
    );
  }

  return (
    <RichMediaFrame
      label=""
      kind="mermaid"
      allowFullscreen={svg !== null}
      fullscreenZoom={true}
      toolbarActions={[{ key: "source", label: labels.showSource, onClick: () => setShowSource(true) }]}
      fullscreenContent={
        svg ? (
          <RichMediaZoomCanvas toolbar={false}>
            {/* 全屏用 CSS contain（viewBox 比例 + max 尺寸），不用 fit-once ——
                JS 拟合量到的是刚 mount 的临时尺寸，会把图压成一条细线。 */}
            <MermaidSvg svg={svg} layout="css" />
          </RichMediaZoomCanvas>
        ) : undefined
      }
    >
      {svg ? <MermaidSvg svg={svg} layout="fit-once" /> : <div className="rc-loading">{labels.rendering}</div>}
    </RichMediaFrame>
  );
};

export const MermaidBlockView = memo(MermaidBlockViewInner, (prev, next) => {
  return (
    prev.streaming === next.streaming &&
    prev.block.id === next.block.id &&
    prev.block.text === next.block.text
  );
});
