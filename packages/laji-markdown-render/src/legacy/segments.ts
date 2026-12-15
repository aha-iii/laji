// Split Markdown into plain text runs and fenced blocks for the rich-content pipeline.

import { shouldTreatFenceAsTable } from "./repair-markdown";
import type { RichContentRegistry } from "./registry";
import type { RichContentBlock, MarkdownSegment, TextPart } from "./types";

const FENCE_OPEN = /(^|\n)(```+|~~~+)([^\n]*)\n/;

let nextSeq = 0;

export function nextRichId(): string {
  nextSeq += 1;
  return `rc-${nextSeq}`;
}

/**
 * Key for a fence, derived from where it opens and its language — never from its body.
 *
 * The body changes on every streamed delta, and `RichMarkdown` keys fence segments by this id:
 * hashing the text remounted the whole block ~25 times a second, which reset `CodeBlockView`'s
 * async Shiki result to plain text each time and made the block visibly strobe while the model
 * wrote it. A fence's opening offset is fixed for the life of the message (streaming only appends
 * at the tail), and no two fences can start at the same offset, so this is unique within a
 * document without tracking the body.
 */
export function stableFenceBlockId(bodyStart: number, lang: string): string {
  let h = 2166136261;
  const payload = `${bodyStart}\0${lang}`;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fence-${bodyStart}-${(h >>> 0).toString(36)}`;
}

/** Reset id sequence (tests only). */
export function resetRichIdSeq(): void {
  nextSeq = 0;
}
export function parseTextWithInlineMedia(text: string, registry: RichContentRegistry): TextPart[] {
  const parts: TextPart[] = [];
  const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = IMAGE_RE.exec(text)) !== null) {
    if (match.index > last) {
      parts.push({ kind: "markdown", text: text.slice(last, match.index) });
    }
    const alt = match[1] ?? "";
    const src = match[2] ?? "";
    const id = nextRichId();
    const block =
      registry.createMediaBlock(src, alt, id) ??
      ({
        kind: "image",
        id,
        src,
        alt,
      } satisfies RichContentBlock);
    parts.push({ kind: "rich", block });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push({ kind: "markdown", text: text.slice(last) });
  }
  return parts;
}

/**
 * Split source into alternating text and fence segments.
 * Trailing unclosed fences use `closed: false` while streaming; finalize (`streaming: false`)
 * treats them as closed so Mermaid / rich handlers run on the full body.
 */
export function splitMarkdownSegments(source: string, registry: RichContentRegistry, streaming: boolean): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  let pos = 0;

  while (pos < source.length) {
    const tail = source.slice(pos);
    const open = FENCE_OPEN.exec(tail);
    if (!open || open.index > 0) {
      const textEnd = open ? pos + open.index : source.length;
      const chunk = source.slice(pos, textEnd).replace(/\s+$/, "");
      if (chunk.length > 0) {
        segments.push({ kind: "text", parts: parseTextWithInlineMedia(chunk, registry) });
      }
      if (!open) break;
      pos = textEnd;
      continue;
    }

    const marker = open[2] ?? "```";
    const lang = (open[3] ?? "").trim();
    const bodyStart = pos + open.index + open[0].length;
    const closeRe = new RegExp(`\\n${escapeRe(marker)}(?=\\s*(?:\\n|$))`, "g");
    closeRe.lastIndex = bodyStart;
    const close = closeRe.exec(source);

    if (!close) {
      const text = source.slice(bodyStart);
      if (shouldTreatFenceAsTable(text)) {
        appendTableMarkdown(segments, text, registry);
        break;
      }
      const id = stableFenceBlockId(bodyStart, lang);
      const block = registry.createFenceBlock(text, lang, id);
      segments.push({
        kind: "fence",
        lang,
        text,
        closed: !streaming,
        block: block ?? { kind: "code", id, language: lang || "text", text },
      });
      break;
    }

    const text = source.slice(bodyStart, close.index);
    if (shouldTreatFenceAsTable(text)) {
      appendTableMarkdown(segments, text, registry);
      pos = close.index + close[0].length;
      continue;
    }
    const id = stableFenceBlockId(bodyStart, lang);
    const block = registry.createFenceBlock(text, lang, id);
    segments.push({
      kind: "fence",
      lang,
      text,
      closed: true,
      block: block ?? { kind: "code", id, language: lang || "text", text },
    });
    pos = close.index + close[0].length;
  }

  if (segments.length === 0 && source.length > 0) {
    segments.push({ kind: "text", parts: parseTextWithInlineMedia(source, registry) });
  }

  if (streaming) {
    for (const seg of segments) {
      if (seg.kind === "fence" && !seg.closed && seg.block?.kind === "mermaid") {
        seg.block = { kind: "code", id: seg.block.id, language: seg.lang || "mermaid", text: seg.text };
      }
    }
  }

  return segments;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Merge table-row fence bodies into the preceding text chunk (one marked parse). */
function appendTableMarkdown(segments: MarkdownSegment[], tableMd: string, registry: RichContentRegistry): void {
  const chunk = tableMd.trim();
  if (chunk === "") return;
  const prev = segments[segments.length - 1];
  if (prev?.kind === "text") {
    const last = prev.parts[prev.parts.length - 1];
    if (last?.kind === "markdown") {
      last.text = `${last.text.replace(/\s+$/, "")}\n${chunk}`;
      return;
    }
  }
  segments.push({ kind: "text", parts: parseTextWithInlineMedia(chunk, registry) });
}
