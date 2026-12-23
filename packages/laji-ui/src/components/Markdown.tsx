import { memo, useMemo, useRef } from "react";

import type { LoadMediaFn, MarkdownViewProps, RenderProfile } from "@laji/markdown-contract";
import { MarkdownLabelsProvider } from "@laji/markdown-render";

import { useT } from "../i18n";
import { useSteadyStreamText } from "../hooks/useSteadyStreamText";
import { markdownLabelsFromT } from "../markdown-labels";
import { useMarkdownRenderer } from "../markdown-provider";
import { useStreamingSelectionHold } from "../selection-hold";

export { renderMarkdownHtml as renderMarkdown } from "@laji/markdown-render";

interface Props {
  text: string;
  profile?: RenderProfile;
  streaming?: boolean;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: MarkdownViewProps["onOpenFile"];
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
  // 流式增量按网络到达率来，远高于一次 markdown 重排的合理代价：节流到固定节拍再重排，
  // 收尾时立刻提交最终文本（见 useSteadyStreamText）。节流器必须坐在 memo 边界外面：
  // 节拍未到时下游拿到的还是同一个字符串，整棵 markdown 子树就能跳过。
  const steadyText = useSteadyStreamText(text, streaming);
  return (
    <MarkdownReady
      text={steadyText}
      profile={profile}
      streaming={streaming}
      loadMedia={loadMedia}
      onOpenExternal={onOpenExternal}
      onOpenFile={onOpenFile}
      onCodeContextMenu={onCodeContextMenu}
    />
  );
}

/** 重排边界：文本（节拍后）不变就不重新解析、换 DOM。 */
const MarkdownReady = memo(function MarkdownReady({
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
  // 收尾也会重建 DOM，所以保留已显示的正文和流式状态，直到用户清掉选区。
  const rendered = useRef({ text, profile, streaming });
  const canStream = streaming || rendered.current.streaming;
  const held = useStreamingSelectionHold(canStream);
  if (!canStream || !held) rendered.current = { text, profile, streaming };
  const { text: renderedText, profile: renderedProfile, streaming: renderedStreaming } = rendered.current;

  const document = useMemo(
    () => renderer.prepare(renderedText, { profile: renderedProfile, streaming: renderedStreaming }),
    [renderer, renderedText, renderedProfile, renderedStreaming],
  );

  // The view instance must stay stable across deltas *and* across the stream:→final: switch.
  // RichMarkdown reconciles segments by stable block ids, so any key derived from the text
  // remounts the whole subtree on every delta batch (~25/s) and, worse, one final time when the
  // answer stops streaming. That last remount rebuilt every chunk at once — the finished answer
  // visibly re-rendered a beat after the last token ("抽搐"), and, on sessions with many turns,
  // the height it reclaimed pushed the rows the reader was looking at up or down. Rich blocks
  // already receive `streaming` as a prop and upgrade in place, so no remount is needed.
  const viewKey = renderedProfile;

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
        streaming={renderedStreaming}
        loadMedia={loadMedia}
        onOpenExternal={openExternal}
        onOpenFile={onOpenFile}
        onCodeContextMenu={onCodeContextMenu}
      />
    </MarkdownLabelsProvider>
  );
}, markdownPropsEqual);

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
