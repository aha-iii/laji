import { useEffect, useState } from "react";

import { useMarkdownLabels } from "../../labels-context";
import { resolveMediaSrc } from "../resolve-media";
import type { RichContentRenderProps, VideoRichBlock } from "../types";
import { RichMediaFrame } from "./RichMediaFrame";

export function VideoBlockView({ block, loadMedia, onOpenExternal }: RichContentRenderProps<VideoRichBlock>) {
  const labels = useMarkdownLabels();
  const [resolved, setResolved] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    void resolveMediaSrc(block.src, loadMedia).then((url) => {
      if (cancelled) return;
      setResolved(url);
      if (!url) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [block.src, loadMedia]);

  const videoProps = { className: "rc-video-media", controls: true, preload: "metadata" as const, src: resolved ?? "", title: block.title };

  return (
    <RichMediaFrame
      label={block.title || labels.video}
      kind="video"
      allowFullscreen={resolved !== null}
      toolbarActions={
        onOpenExternal && resolved ? [{ key: "open", label: labels.openExternal, onClick: () => onOpenExternal(resolved) }] : []
      }
      fullscreenContent={resolved ? <video {...videoProps} /> : undefined}
    >
      {resolved ? (
        <video {...videoProps} />
      ) : failed ? (
        <div className="rc-error">{labels.videoFailed(block.src)}</div>
      ) : (
        <div className="rc-loading">{labels.loading}</div>
      )}
    </RichMediaFrame>
  );
}
