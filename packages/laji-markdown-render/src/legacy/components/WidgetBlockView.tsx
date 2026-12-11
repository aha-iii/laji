import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { WidgetRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypeActionContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";
import { CodeBlockView } from "./CodeBlockView";
import { RichMediaFullscreenOverlay } from "./RichMediaFullscreenOverlay";
import { MAX_PREVIEW_HEIGHT, usePrototypeHeightGate } from "../prototype-height";
import { RichMediaFrame } from "./RichMediaFrame";

const WIDGET_BRIDGE_SCRIPT = `<script>
(function(){
  var lastH = 0;
  function postHeight(){
    if (!document.body) return;
    var h = Math.ceil(Math.max(document.body.scrollHeight, document.body.offsetHeight));
    if (h > 0 && Math.abs(h - lastH) >= 2) {
      lastH = h;
      window.parent.postMessage({ type: "laji:prototype-height", height: h }, "*");
    }
  }
  window.lajiSendToChat = function(prompt, event, payload){
    window.parent.postMessage({ type: "laji:prototype-action", prompt: prompt, event: event, payload: payload }, "*");
  };
  window.addEventListener("load", postHeight);
  if (typeof ResizeObserver !== "undefined" && document.body) {
    new ResizeObserver(postHeight).observe(document.body);
  }
  setTimeout(postHeight, 60);
})();
</script>`;

function buildWidgetSrcDoc(rawHtml: string, isDark: boolean, centerInViewport = false): string {
  const trimmed = rawHtml.trim();
  const bodyLayout = centerInViewport
    ? "margin: 0; padding: 24px; min-height: 100vh; width: 100%; overflow-x: hidden; display: flex; flex-direction: column; align-items: center; justify-content: center;"
    : "margin: 0; padding: 2px 0; height: auto !important; min-height: 0 !important; width: 100%; overflow-x: hidden;";
  const themeStyle = `<style>
  *, *::before, *::after { box-sizing: border-box; }
  html { ${centerInViewport ? "height: 100%;" : "height: auto !important; min-height: 0 !important;"} color-scheme: ${isDark ? "dark" : "light"}; background: transparent !important; }
  body { ${bodyLayout} background: transparent !important; color: ${isDark ? "#e5e7eb" : "#1f2937"}; }
  ${centerInViewport ? "body > * { max-width: min(960px, 100%); }" : ""}
</style>`;
  const hasHtmlShell = /<html[\s>]/i.test(trimmed) || /<!doctype/i.test(trimmed);
  if (hasHtmlShell) {
    let out = trimmed;
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `${themeStyle}</head>`);
    } else {
      out = `${themeStyle}${out}`;
    }
    if (/<\/body>/i.test(out)) {
      return out.replace(/<\/body>/i, `${WIDGET_BRIDGE_SCRIPT}</body>`);
    }
    return `${out}${WIDGET_BRIDGE_SCRIPT}`;
  }
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
</style>
${themeStyle}
</head>
<body>
${trimmed}
${WIDGET_BRIDGE_SCRIPT}
</body>
</html>`;
}

export function WidgetBlockView({ block, streaming }: RichContentRenderProps<WidgetRichBlock>) {
  const labels = useMarkdownLabels();
  const onAction = useContext(PrototypeActionContext);
  const frame = useRef<HTMLIFrameElement>(null);
  const gate = usePrototypeHeightGate(block.id);
  const fullscreenFrame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const isDark =
    typeof document !== "undefined" &&
    (document.documentElement.dataset.theme === "dark" ||
      (document.documentElement.dataset.theme !== "light" &&
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-color-scheme: dark)").matches));

  const srcDoc = useMemo(() => buildWidgetSrcDoc(block.html, isDark, false), [block.html, isDark]);
  const fullscreenSrcDoc = useMemo(() => buildWidgetSrcDoc(block.html, isDark, true), [block.html, isDark]);

  useLayoutEffect(() => {
    if (streaming || showSource) return;
    const handleMessage = (event: MessageEvent<unknown>) => {
      const fromInline = event.source === frame.current?.contentWindow;
      const fromFullscreen = event.source === fullscreenFrame.current?.contentWindow;
      if (event.origin !== "null" || (!fromInline && !fromFullscreen)) return;

      const message = event.data as { type?: unknown; height?: unknown; prompt?: unknown; event?: unknown; payload?: unknown } | null;
      if (message?.type === "laji:prototype-height" && fromInline) {
        const h = message.height;
        if (typeof h !== "number" || !Number.isFinite(h) || h <= 0) return;
        const clamped = Math.min(Math.ceil(h), MAX_PREVIEW_HEIGHT);
        // 视口回授（min-height:100vh / scrollHeight 自报）在这里被吃掉。
        if (gate.current.accept(clamped) === undefined) return;
        setHeight((prev) => (prev !== undefined && Math.abs(prev - clamped) < 2 ? prev : clamped));
        return;
      }

      if (message?.type === "laji:prototype-action") {
        const detail = {
          path: `widget:${block.id}`,
          prompt: typeof message.prompt === "string" ? message.prompt : undefined,
          event: typeof message.event === "string" ? message.event : undefined,
          payload: message.payload,
        };
        if (onAction) {
          onAction(detail);
        } else if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("laji:prototype-action", { detail }));
        }
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [block.id, onAction, showSource, streaming]);

  if (streaming) {
    return (
      <RichMediaFrame label={block.title ?? ""} kind="prototype" allowFullscreen={false}>
        <CodeBlockView block={{ kind: "code", id: block.id, language: "html", text: block.html }} />
      </RichMediaFrame>
    );
  }

  if (showSource) {
    return (
      <RichMediaFrame
        label={block.title ?? ""}
        kind="prototype"
        allowFullscreen={false}
        toolbarActions={[{ key: "preview", label: "Preview", onClick: () => setShowSource(false) }]}
      >
        <CodeBlockView block={{ kind: "code", id: block.id, language: "html", text: block.html }} />
      </RichMediaFrame>
    );
  }

  return (
    <>
      <div className="rc-widget-seamless">
        <div className="rc-widget-floating-tools" role="toolbar" aria-label="Widget actions">
          <button
            type="button"
            className="rc-tool-btn"
            onClick={() => setViewport((v) => (v === "desktop" ? "mobile" : "desktop"))}
          >
            {viewport === "desktop" ? "Mobile" : "Desktop"}
          </button>
          <button
            type="button"
            className="rc-tool-btn"
            onClick={() => setShowSource(true)}
          >
            {labels.showSource}
          </button>
          <button
            type="button"
            className="rc-tool-btn"
            onClick={() => setFullscreen(true)}
          >
            {labels.fullscreen}
          </button>
        </div>
        <div className={`rc-prototype-stage${viewport === "mobile" ? " rc-prototype-stage--mobile" : ""}`}>
          <iframe
            ref={frame}
            className="rc-webpage-frame rc-prototype-frame"
            style={height != null ? { height } : undefined}
            srcDoc={srcDoc}
            title={block.title ?? "Interactive Widget"}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            loading="lazy"
          />
        </div>
      </div>
      <RichMediaFullscreenOverlay
        open={fullscreen}
        title={block.title ?? "Interactive Widget"}
        exitLabel={labels.exitFullscreen}
        kind="prototype"
        label=""
        zoomLayout={false}
        onClose={() => setFullscreen(false)}
      >
        <div className="rc-prototype-fullscreen-stage">
          <iframe
            ref={fullscreenFrame}
            className="rc-webpage-frame rc-prototype-frame rc-prototype-frame--fullscreen"
            srcDoc={fullscreenSrcDoc}
            title={block.title ?? "Interactive Widget"}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        </div>
      </RichMediaFullscreenOverlay>
    </>
  );
}
