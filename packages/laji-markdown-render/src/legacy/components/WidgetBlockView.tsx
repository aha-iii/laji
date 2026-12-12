import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { WidgetRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypeActionContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";
import { CodeBlockView } from "./CodeBlockView";
import { RichMediaFullscreenOverlay } from "./RichMediaFullscreenOverlay";
import {
  MAX_PREVIEW_HEIGHT,
  recallPreviewHeight,
  rememberPreviewHeight,
  usePreviewVisibilityPause,
  usePrototypeHeightGate,
} from "../prototype-height";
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
  // 离屏时父级按下去：装饰动画先停，回到视口再放开（一个会话里多个预览同时跑动画会拖垮滚动）。
  window.addEventListener("message", function(ev){
    var d = ev.data;
    if (!d || d.type !== "laji:prototype-active") return;
    if (d.active === false) document.documentElement.setAttribute("data-preview-idle", "");
    else document.documentElement.removeAttribute("data-preview-idle");
  });
  setTimeout(postHeight, 60);
})();
</script>`;

const WHEEL_BRIDGE_SCRIPT = `<script>
(function(){
  var LINE_PX = 16;
  function canScroll(node, dy){
    if (!node || node.nodeType !== 1) return false;
    var oy = window.getComputedStyle(node).overflowY;
    if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") return false;
    var max = node.scrollHeight - node.clientHeight;
    if (max <= 1) return false;
    return dy < 0 ? node.scrollTop > 0 : node.scrollTop < max - 1;
  }
  window.addEventListener("wheel", function(ev){
    if (ev.defaultPrevented || ev.ctrlKey) return;
    var dy = ev.deltaY;
    if (ev.deltaMode === 1) dy *= LINE_PX;
    else if (ev.deltaMode === 2) dy *= window.innerHeight || 1;
    if (!dy) return;
    var node = ev.target && ev.target.nodeType === 1 ? ev.target : null;
    while (node && node !== document.documentElement) {
      if (canScroll(node, dy)) {
        window.parent.postMessage({ type: "laji:prototype-wheel", deltaY: dy, mark: true }, "*");
        return;
      }
      node = node.parentElement;
    }
    if (canScroll(document.documentElement, dy)) {
      window.parent.postMessage({ type: "laji:prototype-wheel", deltaY: dy, mark: true }, "*");
      return;
    }
    // 预览自己消费不了这一记滚轮（自适应高度下常见）：拦下默认滚动，否则滚动链会把父窗口
    // 推上去而父窗口收不到这个 wheel（iframe 的滚轮事件不跨文档边界），结果是“页面动了，但
    // 不知道是读者翻的” —— 跟随底部仍然 armed，下一帧高度回授就把他拉回最后一条。
    // 自己能滚时同样要上报（mark），因为一旦滚到边界，接着发生的仍是同一条无手势的链。
    ev.preventDefault();
    window.parent.postMessage({ type: "laji:prototype-wheel", deltaY: dy }, "*");
  }, { passive: false });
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
  html[data-preview-idle] * { animation-play-state: paused !important; }
</style>`;
  const hasHtmlShell = /<html[\s>]/i.test(trimmed) || /<!doctype/i.test(trimmed);
  // 全屏预览自己就是滚动容器，不要往外转（拦下来却没人接 = 那里滚轮彻底失效）。
  const bridge = centerInViewport ? WIDGET_BRIDGE_SCRIPT : `${WIDGET_BRIDGE_SCRIPT}${WHEEL_BRIDGE_SCRIPT}`;
  if (hasHtmlShell) {
    let out = trimmed;
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `${themeStyle}</head>`);
    } else {
      out = `${themeStyle}${out}`;
    }
    if (/<\/body>/i.test(out)) {
      return out.replace(/<\/body>/i, `${bridge}</body>`);
    }
    return `${out}${bridge}`;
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
${bridge}
</body>
</html>`;
}

export function WidgetBlockView({ block, streaming }: RichContentRenderProps<WidgetRichBlock>) {
  const labels = useMarkdownLabels();
  const onAction = useContext(PrototypeActionContext);
  const frame = useRef<HTMLIFrameElement>(null);
  const gate = usePrototypeHeightGate(block.id);
  usePreviewVisibilityPause(frame, block.id);
  const fullscreenFrame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number | undefined>(() => recallPreviewHeight(`widget:${block.id}`));
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [armed, setArmed] = useState(false);

  const isDark =
    typeof document !== "undefined" &&
    (document.documentElement.dataset.theme === "dark" ||
      (document.documentElement.dataset.theme !== "light" &&
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-color-scheme: dark)").matches));

  const srcDoc = useMemo(() => buildWidgetSrcDoc(block.html, isDark, false), [block.html, isDark]);
  const fullscreenSrcDoc = useMemo(() => buildWidgetSrcDoc(block.html, isDark, true), [block.html, isDark]);

  /**
   * 预热：预览在滚到眼前之前就把自己加载完。
   *
   * `loading="lazy"` 的判定发生在「进入视口」那一刻，于是首帧是一片空白（透明主题下就是个
   * 洞），紧接着高度从 320px 回授成真实值 —— 看着就是「往上滚到内置 HTML 时整屏闪一下」，
   * 而这次高度变化还会让贴底跟随把视口拽回最后一条。留出一屏多的余量先加载，滚到时布局已稳。
   */
  useEffect(() => {
    if (armed) return;
    const el = frame.current;
    if (!el || typeof IntersectionObserver !== "function") {
      setArmed(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setArmed(true);
      observer.disconnect();
    }, { rootMargin: "1600px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [armed]);

  useLayoutEffect(() => {
    if (streaming || showSource) return;
    const handleMessage = (event: MessageEvent<unknown>) => {
      const fromInline = event.source === frame.current?.contentWindow;
      const fromFullscreen = event.source === fullscreenFrame.current?.contentWindow;
      if (event.origin !== "null" || (!fromInline && !fromFullscreen)) return;

      const message = event.data as { type?: unknown; height?: unknown; prompt?: unknown; event?: unknown; payload?: unknown; deltaY?: unknown } | null;
      if (message?.type === "laji:prototype-wheel" && fromInline) {
        const { deltaY, mark } = message as { deltaY?: unknown; mark?: unknown };
        if (typeof deltaY !== "number" || !Number.isFinite(deltaY) || deltaY === 0) return;
        // 冒泡事件进 `useConversationScroll` 的同一条滚轮链：预览里的滚轮既要推动会话滚动区，
        // 也要被记成读者的手势 —— 只推不记，下一帧高度回授就把他拉回最后一条。
        // `mark` 是预览自己能滚的情况：不推，但要记账。
        frame.current?.dispatchEvent(new CustomEvent("laji:wheel-chain", { bubbles: true, detail: { deltaY, mark: mark === true } }));
        return;
      }
      if (message?.type === "laji:prototype-height" && fromInline) {
        const h = message.height;
        if (typeof h !== "number" || !Number.isFinite(h) || h <= 0) return;
        const clamped = Math.min(Math.ceil(h), MAX_PREVIEW_HEIGHT);
        // 视口回授（min-height:100vh / scrollHeight 自报）在这里被吃掉。
        if (gate.current.accept(clamped) === undefined) return;
        rememberPreviewHeight(`widget:${block.id}`, clamped);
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
            srcDoc={armed ? srcDoc : undefined}
            title={block.title ?? "Interactive Widget"}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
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
