import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { PrototypeRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypeActionContext, PrototypePreviewContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";
import {
  MAX_PREVIEW_HEIGHT,
  recallPreviewHeight,
  rememberPreviewHeight,
  usePreviewVisibilityPause,
  usePrototypeHeightGate,
} from "../prototype-height";
import { RichMediaFrame } from "./RichMediaFrame";

export function PrototypeBlockView({ block, onOpenFile }: RichContentRenderProps<PrototypeRichBlock>) {
  const labels = useMarkdownLabels();
  const resolve = useContext(PrototypePreviewContext);
  const onAction = useContext(PrototypeActionContext);
  const [result, setResult] = useState<{ resolve: typeof resolve; path: string; url: string | null }>();
  const frame = useRef<HTMLIFrameElement>(null);
  const fullscreenFrame = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState<{ url: string; height: number }>();
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!resolve) return;
    let active = true;
    void resolve(block.path).catch(() => null).then((url) => {
      if (active) setResult({ resolve, path: block.path, url });
    });
    return () => { active = false; };
  }, [block.path, resolve]);

  const url = result && result.resolve === resolve && result.path === block.path ? result.url : undefined;
  const gate = usePrototypeHeightGate(url);
  usePreviewVisibilityPause(frame, url);

  /**
   * 预热：与 `WidgetBlockView` 同一个理由 —— `loading="lazy"` 让首帧是空白（透明主题下就是
   * 一个洞），随后高度从 320px 回授成真实值；读者看到的是「滚到这里闪一下」外加拿位被拽走。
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
    if (!url) return;
    const handleMessage = (event: MessageEvent<unknown>) => {
      const fromInline = event.source === frame.current?.contentWindow;
      const fromFullscreen = event.source === fullscreenFrame.current?.contentWindow;
      if (event.origin !== "null" || (!fromInline && !fromFullscreen)) return;

      const message = event.data as { type?: unknown; height?: unknown; prompt?: unknown; event?: unknown; payload?: unknown } | null;
      if (message?.type === "laji:prototype-height" && fromInline) {
        const { height } = message;
        if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return;
        const frameHeight = Math.min(Math.ceil(height) + 2, MAX_PREVIEW_HEIGHT);
        // 视口回授（100vh / scrollHeight 自报）在这里被吃掉，不往上抬预览框。
        if (gate.current.accept(frameHeight) === undefined) return;
        rememberPreviewHeight(block.path, frameHeight);
        setSize((previous) => (
          previous?.url === url && previous.height === frameHeight ? previous : { url, height: frameHeight }
        ));
        return;
      }

      if (message?.type === "laji:prototype-wheel" && (fromInline || fromFullscreen)) {
        const { deltaY, mark } = message as { deltaY?: unknown; mark?: unknown };
        if (typeof deltaY !== "number" || !Number.isFinite(deltaY) || deltaY === 0) return;
        // 预览文档里的滚轮不跨文档边界，这里把它交回会话滚动区：整条链只记一次手势、只滚一次。
        const target = fromInline ? frame.current : fullscreenFrame.current;
        target?.dispatchEvent(new CustomEvent("laji:wheel-chain", { bubbles: true, detail: { deltaY, mark: mark === true } }));
        return;
      }

      if (message?.type === "laji:prototype-action") {
        const detail = {
          path: block.path,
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
  }, [block.path, onAction, url]);

  if (url) {
    // 回授之前先把上次量到的高度用上：否则每个预览框都从 320px 开始，一量到真实值就把
    // 底下的内容整体挪一次——滚上滚下反复经过预览区，就是“位置一直在跳”。
    const placeholderHeight = size?.url === url ? size.height : recallPreviewHeight(block.path);
    return (
      <RichMediaFrame
        label={block.path}
        kind="prototype"
        showToolbar={false}
        allowFullscreen={true}
        fullscreenContent={
          <div className="rc-prototype-fullscreen-stage">
            <iframe
              key={`${url}-fullscreen`}
              ref={fullscreenFrame}
              className="rc-webpage-frame rc-prototype-frame rc-prototype-frame--fullscreen"
              src={`${url}#laji-fullscreen`}
              title={block.path}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
            />
          </div>
        }
      >
        <div className="rc-prototype-stage">
          <iframe
            key={url}
            ref={frame}
            className="rc-webpage-frame rc-prototype-frame"
            style={placeholderHeight ? { height: placeholderHeight } : undefined}
            src={armed ? url : undefined}
            title={block.path}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        </div>
      </RichMediaFrame>
    );
  }

  if (resolve && url === undefined) return <p className="rc-prototype-status" role="status">{labels.loading}</p>;
  return (
    <p className="rc-prototype-status">
      {labels.prototypeUnavailable}{" "}
      {onOpenFile ? (
        <button type="button" className="rc-link-btn" onClick={() => onOpenFile(block.path, undefined, undefined, "file")}>{block.path}</button>
      ) : block.path}
    </p>
  );
}
