import { useState } from "react";

import { useMarkdownLabels } from "../../labels-context";
import type { RichContentRenderProps, WebPageRichBlock } from "../types";
import { RichMediaFrame } from "./RichMediaFrame";

export function WebPageBlockView({ block, onOpenExternal }: RichContentRenderProps<WebPageRichBlock>) {
  const labels = useMarkdownLabels();
  const [blocked, setBlocked] = useState(false);

  const openExternal = () => {
    if (onOpenExternal) onOpenExternal(block.url);
    else window.open(block.url, "_blank", "noopener,noreferrer");
  };

  const frame = blocked ? (
    <div className="rc-webpage-fallback">
      <p>{labels.webpageBlocked}</p>
      <button type="button" className="rc-link-btn" onClick={openExternal}>
        {block.url}
      </button>
    </div>
  ) : (
    <iframe
      className="rc-webpage-frame"
      src={block.url}
      title={block.title || block.url}
      sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setBlocked(true)}
    />
  );

  const fullscreenFrame = blocked ? (
    frame
  ) : (
    <iframe
      className="rc-webpage-frame rc-webpage-frame-full"
      src={block.url}
      title={block.title || block.url}
      sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
      referrerPolicy="no-referrer"
    />
  );

  return (
    <RichMediaFrame
      label={block.title || block.url}
      kind="webpage"
      allowFullscreen={!blocked}
      toolbarActions={[{ key: "open", label: labels.openExternal, onClick: openExternal }]}
      fullscreenContent={fullscreenFrame}
    >
      {frame}
    </RichMediaFrame>
  );
}
