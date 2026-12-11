import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { PrototypeRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypeActionContext, PrototypePreviewContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";
import { MAX_PREVIEW_HEIGHT, usePrototypeHeightGate } from "../prototype-height";
import { RichMediaFrame } from "./RichMediaFrame";

export function PrototypeBlockView({ block, onOpenFile }: RichContentRenderProps<PrototypeRichBlock>) {
  const labels = useMarkdownLabels();
  const resolve = useContext(PrototypePreviewContext);
  const onAction = useContext(PrototypeActionContext);
  const [result, setResult] = useState<{ resolve: typeof resolve; path: string; url: string | null }>();
  const frame = useRef<HTMLIFrameElement>(null);
  const fullscreenFrame = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState<{ url: string; height: number }>();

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
        setSize((previous) => (
          previous?.url === url && previous.height === frameHeight ? previous : { url, height: frameHeight }
        ));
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
              src={url}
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
            style={size?.url === url ? { height: size.height } : undefined}
            src={url}
            title={block.path}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            loading="lazy"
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
