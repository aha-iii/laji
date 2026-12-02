import { memo, useEffect, useMemo, useRef, useState } from "react";

import type { LoadMediaFn, RenderProfile } from "@laji/markdown-contract";
import { MarkdownLabelsProvider } from "@laji/markdown-render";

import { useT } from "../i18n";
import { markdownLabelsFromT } from "../markdown-labels";
import { useMarkdownRenderer } from "../markdown-provider";
import { useSelectionHold } from "../selection-hold";

export { renderMarkdownHtml as renderMarkdown } from "@laji/markdown-render";

interface Props {
  text: string;
  profile?: RenderProfile;
  streaming?: boolean;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
}

function MarkdownBase({
  text,
  profile = "interim",
  streaming = false,
  loadMedia,
  onOpenExternal,
  onOpenFile,
  onCodeContextMenu,
}: Props) {
  const t = useT();
  const renderer = useMarkdownRenderer();
  const labels = useMemo(() => markdownLabelsFromT(t), [t]);
  const wasStreaming = useRef(streaming);
  const [finalizeGen, setFinalizeGen] = useState(0);
  useEffect(() => {
    if (wasStreaming.current && !streaming) {
      setFinalizeGen((g) => g + 1);
    }
    wasStreaming.current = streaming;
  }, [streaming]);

  // 读者正在时间线上选字：正文停在上一批，别动 DOM。每次 delta 都是整块 innerHTML 替换，
  // 端点文本节点一换，浏览器就把选区连同正在进行的拖拽一起丢掉（见 selection-hold）。
  const held = useSelectionHold(streaming === true);
  const frozenText = useRef(text);
  if (!held) frozenText.current = text;
  const renderedText = held && streaming ? frozenText.current : text;

  const document = useMemo(
    () => renderer.prepare(renderedText, { profile, streaming }),
    [renderer, renderedText, profile, streaming, finalizeGen],
  );

  // While streaming the view instance must stay stable: RichMarkdown reconciles segments by
  // stable block ids, so a key derived from text.length remounts the whole subtree on every
  // delta batch (~25/s), discarding all segment-level reuse and rebuilding code blocks / media
  // mid-stream. The stream:→final: switch (plus finalizeGen) still forces exactly one fresh
  // mount when the answer finalizes.
  const viewKey = streaming
    ? `stream:${profile}`
    : `final:${profile}:${finalizeGen}:${text.length}`;

  const openExternal =
    onOpenExternal ??
    ((url: string) => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
  const View = renderer.MarkdownView;
  return (
    <MarkdownLabelsProvider labels={labels}>
      <View
        key={viewKey}
        document={document}
        streaming={streaming}
        loadMedia={loadMedia}
        onOpenExternal={openExternal}
        onOpenFile={onOpenFile}
        onCodeContextMenu={onCodeContextMenu}
      />
    </MarkdownLabelsProvider>
  );
}

/**
 * Memoized markdown boundary.
 *
 * A session commits once per outbound event batch, and every one of those commits re-renders the
 * whole timeline. Without this boundary each already-finished answer would rebuild its markdown
 * tree on every commit, which is exactly what made opening a long conversation look like watching
 * it run a second time. With it, a batch that only advances the live turn leaves every historical
 * answer untouched.
 *
 * Handler props are deliberately left out of the comparison: the renderer's JSX re-creates them on
 * every commit, but their meaning (open this path, open this URL, show the code context menu) is
 * stable, so comparing them would defeat the memo. Values that change what is rendered *are* part
 * of the comparison, and defaults are normalized so an omitted prop matches its default.
 */
function markdownPropsEqual(a: Props, b: Props): boolean {
  return (
    a.text === b.text &&
    (a.profile ?? "interim") === (b.profile ?? "interim") &&
    (a.streaming ?? false) === (b.streaming ?? false) &&
    a.loadMedia === b.loadMedia
  );
}

export const Markdown = memo(MarkdownBase, markdownPropsEqual);
