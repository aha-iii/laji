import { useContext, useEffect, useState } from "react";

import type { PrototypeRichBlock } from "@laji/markdown-contract";

import { useMarkdownLabels } from "../../labels-context";
import { PrototypePreviewContext } from "../../prototype-preview";
import type { RichContentRenderProps } from "../types";

export function PrototypeBlockView({ block, onOpenFile }: RichContentRenderProps<PrototypeRichBlock>) {
  const labels = useMarkdownLabels();
  const resolve = useContext(PrototypePreviewContext);
  const [result, setResult] = useState<{ resolve: typeof resolve; path: string; url: string | null }>();

  useEffect(() => {
    if (!resolve) return;
    let active = true;
    void resolve(block.path).catch(() => null).then((url) => {
      if (active) setResult({ resolve, path: block.path, url });
    });
    return () => { active = false; };
  }, [block.path, resolve]);

  const url = result && result.resolve === resolve && result.path === block.path ? result.url : undefined;
  if (url) {
    return (
      <iframe
        className="rc-webpage-frame rc-prototype-frame"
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
        <button type="button" className="rc-link-btn" onClick={() => onOpenFile(block.path)}>{block.path}</button>
      ) : block.path}
    </p>
  );
}
