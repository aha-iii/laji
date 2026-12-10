import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { PrototypeRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypePreviewContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";

const MAX_PREVIEW_HEIGHT = 1200;

export function PrototypeBlockView({ block, onOpenFile }: RichContentRenderProps<PrototypeRichBlock>) {
  const labels = useMarkdownLabels();
  const resolve = useContext(PrototypePreviewContext);
  const [result, setResult] = useState<{ resolve: typeof resolve; path: string; url: string | null }>();
  const frame = useRef<HTMLIFrameElement>(null);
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

  useLayoutEffect(() => {
    if (!url) return;
    const handleSize = (event: MessageEvent<unknown>) => {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow) return;
      const message = event.data as { type?: unknown; height?: unknown } | null;
      if (message?.type !== "laji:prototype-height") return;
      const { height } = message;
      if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return;
      const frameHeight = Math.min(Math.ceil(height) + 2, MAX_PREVIEW_HEIGHT);
      setSize((previous) => (
        previous?.url === url && previous.height === frameHeight ? previous : { url, height: frameHeight }
      ));
    };
    window.addEventListener("message", handleSize);
    return () => window.removeEventListener("message", handleSize);
  }, [url]);

  if (url) {
    return (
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
