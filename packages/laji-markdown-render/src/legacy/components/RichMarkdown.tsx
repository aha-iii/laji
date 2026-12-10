import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import type { MarkdownSegment, RenderProfile } from "@laji/markdown-contract";

import { normalizeAssistantAnswer, stripMidRunReportSkeleton } from "../normalize-assistant-answer";
import { repairMarkdownForRender } from "../repair-markdown";
import type { RichContentRegistry } from "../registry";
import { splitMarkdownSegments } from "../segments";
import type { LoadMediaFn } from "../types";
import { MarkdownHtml } from "./MarkdownHtml";
import { RichBlockView } from "./RichBlockView";

interface Props {
  text: string;
  profile?: RenderProfile;
  segments?: readonly MarkdownSegment[];
  streaming?: boolean;
  registry: RichContentRegistry;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
}

export function RichMarkdown({
  text,
  profile = "interim",
  segments: externalSegments,
  streaming = false,
  registry,
  loadMedia,
  onOpenExternal,
  onOpenFile,
  onCodeContextMenu,
}: Props) {
  const normalized = useMemo(() => {
    if (externalSegments) return text;
    let n = text;
    if (profile === "answer") {
      n = normalizeAssistantAnswer(n, { streaming });
    } else if (profile === "thought" || profile === "interim") {
      n = stripMidRunReportSkeleton(n);
    }
    return repairMarkdownForRender(n, { streaming });
  }, [text, profile, streaming, externalSegments]);

  const segments = useMemo(() => {
    if (externalSegments) return externalSegments;
    return splitMarkdownSegments(normalized, registry, streaming);
  }, [externalSegments, normalized, registry, streaming]);

  // 流式期间保住用户的拖选：每个 delta 批次都会整块重建 .md-chunk 的 innerHTML（选区被抹），
  // 但用户选中的是前面未变的内容 —— 在 selectionchange 里记下选区相对本容器的文本偏移，
  // 每次提交后若两端仍能落回新 DOM，就按偏移恢复。偏移只增不减（尾部追加），恢复是稳定的。
  const rootRef = useRef<HTMLDivElement>(null);
  const savedSel = useRef<{ start: number; end: number; backward: boolean } | null>(null);
  useEffect(() => {
    if (!streaming) return;
    const onSelect = () => {
      const root = rootRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) {
        savedSel.current = null;
        return;
      }
      if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) {
        savedSel.current = null;
        return;
      }
      const start = textOffsetIn(root, sel.anchorNode, sel.anchorOffset);
      const end = textOffsetIn(root, sel.focusNode, sel.focusOffset);
      if (start < 0 || end < 0) {
        savedSel.current = null;
        return;
      }
      savedSel.current = { start, end, backward: start > end };
    };
    document.addEventListener("selectionchange", onSelect);
    return () => {
      document.removeEventListener("selectionchange", onSelect);
      savedSel.current = null;
    };
  }, [streaming]);
  useLayoutEffect(() => {
    if (!streaming) return;
    const saved = savedSel.current;
    const root = rootRef.current;
    if (!saved || !root || saved.start === saved.end) return;
    const a = locateText(root, saved.backward ? saved.end : saved.start);
    const b = locateText(root, saved.backward ? saved.start : saved.end);
    if (!a || !b) return;
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    sel.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
  });

  const profileClass =
    profile === "answer" ? "md-profile-answer" : profile === "thought" ? "md-profile-thought" : "md-profile-interim";

  return (
    <div ref={rootRef} className={`md ${profileClass}${streaming ? " md-streaming" : ""}`}>
      {segments.map((seg, index) => (
        <SegmentView
          key={seg.kind === "fence" && seg.block ? seg.block.id : `${seg.kind}-${index}`}
          segment={seg}
          registry={registry}
          loadMedia={loadMedia}
          onOpenExternal={onOpenExternal}
          onOpenFile={onOpenFile}
          onCodeContextMenu={onCodeContextMenu}
          streaming={streaming}
          profile={profile}
        />
      ))}
    </div>
  );
}

function SegmentView({
  segment,
  registry,
  loadMedia,
  onOpenExternal,
  onOpenFile,
  onCodeContextMenu,
  streaming,
  profile,
}: {
  segment: MarkdownSegment;
  registry: RichContentRegistry;
  loadMedia?: LoadMediaFn;
  onOpenExternal?: (url: string) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
  streaming?: boolean;
  profile: RenderProfile;
}) {
  if (segment.kind === "fence") {
    if (!segment.block) return null;
    if (segment.block.kind === "prototype" && (profile !== "answer" || streaming)) {
      return <pre className="rc-code"><code>{segment.text}</code></pre>;
    }
    if (profile === "thought" && segment.block.kind === "mermaid" && streaming) {
      return (
        <pre className="rc-code rc-code--diagram">
          <code>{segment.text}</code>
        </pre>
      );
    }
    return (
      <RichBlockView
        block={segment.block}
        registry={registry}
        loadMedia={loadMedia}
        onOpenExternal={onOpenExternal}
        onOpenFile={onOpenFile}
        onCodeContextMenu={onCodeContextMenu}
        streaming={streaming && !segment.closed}
      />
    );
  }
  return (
    <>
      {segment.parts.map((part, i) =>
        part.kind === "markdown" ? (
          <MarkdownHtml
            key={`md-${i}`}
            html={part.text}
            streaming={streaming && i === segment.parts.length - 1}
            onOpenFile={onOpenFile}
          />
        ) : (
          <RichBlockView
            key={part.block.id}
            block={part.block}
            registry={registry}
            loadMedia={loadMedia}
            onOpenExternal={onOpenExternal}
            onOpenFile={onOpenFile}
            onCodeContextMenu={onCodeContextMenu}
            streaming={streaming}
          />
        ),
      )}
    </>
  );
}

/** 选区端点在本容器全部文本中的字符偏移；端点不在文本节点内时返回 -1。 */
function textOffsetIn(root: HTMLElement, node: Node, offset: number): number {
  if (!(node instanceof Text)) return -1;
  const probe = document.createRange();
  try {
    probe.selectNodeContents(root);
    probe.setEnd(node, offset);
  } catch {
    return -1;
  }
  return probe.toString().length;
}

/** 把字符偏移落回当前 DOM：树遍历累计文本长度，返回 (node, offset)；越界返回 null。 */
function locateText(root: HTMLElement, charOffset: number): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = charOffset;
  for (let node = walker.nextNode(); node instanceof Text; node = walker.nextNode()) {
    const len = node.data.length;
    if (remaining <= len) return { node, offset: remaining };
    remaining -= len;
  }
  return null;
}