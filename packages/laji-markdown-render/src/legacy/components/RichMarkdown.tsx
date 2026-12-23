import { memo, useMemo } from "react";

import type { MarkdownSegment, MarkdownViewProps, RenderProfile } from "@laji/markdown-contract";

import { normalizeAssistantAnswer, stripMidRunReportSkeleton } from "../normalize-assistant-answer";
import { repairMarkdownForRender } from "../repair-markdown";
import type { RichContentRegistry } from "../registry";
import { splitMarkdownSegments } from "../segments";
import type { LoadMediaFn, RichContentBlock } from "../types";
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
  onOpenFile?: MarkdownViewProps["onOpenFile"];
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

  const profileClass =
    profile === "answer" ? "md-profile-answer" : profile === "thought" ? "md-profile-thought" : "md-profile-interim";

  return (
    <div className={`md ${profileClass}${streaming ? " md-streaming" : ""}`}>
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
/**
 * A streamed delta re-parses the whole message, so every block arrives as a fresh object even when
 * its content is untouched. Compare block values instead of identity: an unchanged fence then
 * keeps its rendered subtree (and its Shiki result) while the tail of the message grows.
 * Only flat fields are compared; rich nested blocks report a mismatch and re-render as before.
 */
function sameBlock(a: RichContentBlock, b: RichContentBlock): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.id !== b.id) return false;
  const aKeys = Object.keys(a) as (keyof RichContentBlock)[];
  const bKeys = Object.keys(b) as (keyof RichContentBlock)[];
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.is(a[key], b[key]));
}

function sameSegment(a: MarkdownSegment, b: MarkdownSegment): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "fence") {
    if (b.kind !== "fence") return false;
    if (a.closed !== b.closed || a.lang !== b.lang || a.text !== b.text) return false;
    if (a.block === b.block) return true;
    return !!a.block && !!b.block && sameBlock(a.block, b.block);
  }
  if (b.kind !== "text" || a.parts.length !== b.parts.length) return false;
  return a.parts.every((part, index) => {
    const other = b.parts[index]!;
    if (part.kind !== other.kind) return false;
    if (part.kind === "markdown") return other.kind === "markdown" && part.text === other.text;
    return other.kind === "rich" && sameBlock(part.block, other.block);
  });
}

/**
 * Segment boundary for the streaming path.
 *
 * Rendering-props are compared by value; handlers are deliberately skipped — the renderer
 * re-creates them on every commit and their meaning is stable (same convention as the Memoized
 * markdown boundary in laji-ui).
 */
const SegmentView = memo(function SegmentView({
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
  onOpenFile?: MarkdownViewProps["onOpenFile"];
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
}, (prev, next) =>
  prev.streaming === next.streaming &&
  prev.profile === next.profile &&
  prev.registry === next.registry &&
  prev.loadMedia === next.loadMedia &&
  sameSegment(prev.segment, next.segment),
);
