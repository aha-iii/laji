import { useMemo } from "react";

import type { MarkdownSegment, MarkdownViewProps, RenderProfile } from "@laji/markdown-contract";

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
}
