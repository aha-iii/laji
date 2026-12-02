import { useEffect, useState } from "react";

import { useMarkdownLabels } from "../../labels-context";
import { isLocalPath, resolveMediaSrc } from "../resolve-media";
import type { ImageRichBlock, RichContentRenderProps } from "../types";
import { RichMediaFrame } from "./RichMediaFrame";

export function ImageBlockView({ block, loadMedia, onOpenExternal }: RichContentRenderProps<ImageRichBlock>) {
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

  const openExternal = () => {
    if (resolved && onOpenExternal) onOpenExternal(resolved);
    else if (isLocalPath(block.src) && onOpenExternal) onOpenExternal(block.src);
  };

  const imageProps = { className: "rc-image-media", src: resolved ?? "", alt: block.alt, loading: "lazy" as const };

  return (
    <RichMediaFrame
      label={block.alt || labels.image}
      kind="image"
      allowFullscreen={resolved !== null}
      fullscreenZoom={resolved !== null}
      toolbarActions={onOpenExternal ? [{ key: "open", label: labels.openExternal, onClick: openExternal }] : []}
      fullscreenContent={resolved ? <img {...imageProps} /> : undefined}
    >
      {resolved ? (
        <img {...imageProps} />
      ) : failed ? (
        <div className="rc-error">
          {isLocalPath(block.src) ? labels.imageLocalUnavailable(block.src) : labels.imageFailed(block.src)}
        </div>
      ) : (
        <div className="rc-loading">{labels.loading}</div>
      )}
      {block.alt && <figcaption className="rc-caption">{block.alt}</figcaption>}
    </RichMediaFrame>
  );
}
