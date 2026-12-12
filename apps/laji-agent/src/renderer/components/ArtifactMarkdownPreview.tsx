import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { Markdown } from "@nerve-ext/webview/components/Markdown";
import {
  addFileComment,
  removeFileComment,
  updateFileComment,
  useFileComments,
  type FileComment,
} from "@nerve-ext/webview/file-comments";

export interface ArtifactComment {
  id: string;
  quote: string;
  comment: string;
}

interface Props {
  path: string;
  markdown: string;
  onOpenFile?(path: string, line?: number, endLine?: number, openMode?: "file"): void;
  onSubmitPrompt?(prompt: string): void;
}

const ARTIFACT_PATH_RE = /(?:^|[\\/])(?:\.laji[\\/]artifacts|docs)[\\/].+\.mdx?$/i;

function isExecutableArtifact(path: string, markdown: string): boolean {
  if (ARTIFACT_PATH_RE.test(path)) return true;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!fm) return false;
  return /^(?:executable|proceed)\s*:\s*true\b/im.test(fm[1] ?? "");
}

function stripFrontMatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "");
}

const MemoMarkdown = memo(function MemoMarkdown({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile?: Props["onOpenFile"];
}) {
  return <Markdown text={text} streaming={false} onOpenFile={onOpenFile} />;
});

function clearHighlights(root: HTMLElement): void {
  const marks = root.querySelectorAll("mark.nd-artifact-hl");
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  });
}

function applyCommentHighlights(root: HTMLElement, comments: readonly ArtifactComment[]): void {
  clearHighlights(root);
  if (comments.length === 0) return;

  for (const c of comments) {
    const rawNeedle = c.quote.replace(/…$/, "").trim();
    if (rawNeedle.length < 2) continue;

    // Collect live text nodes (skipping our own floating UI controls).
    const segments: Array<{ node: Text; start: number; end: number }> = [];
    let fullText = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const el = n.parentElement;
        if (!el) return NodeFilter.FILTER_REJECT;
        if (el.closest(".nd-artifact-selection-pill, .nd-code-comment-popover")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let current: Node | null;
    while ((current = walker.nextNode())) {
      const txt = current as Text;
      const len = txt.data.length;
      if (len === 0) continue;
      segments.push({ node: txt, start: fullText.length, end: fullText.length + len });
      fullText += txt.data;
    }

    // Build a whitespace-stripped copy of fullText with a map back to raw offsets,
    // so multi-line selections spanning <li> / <p> / <code> match across newlines.
    let normFull = "";
    const normToRaw: number[] = [];
    for (let i = 0; i < fullText.length; i++) {
      const ch = fullText[i]!;
      if (!/\s/.test(ch)) {
        normFull += ch;
        normToRaw.push(i);
      }
    }

    const normNeedle = rawNeedle.replace(/\s+/g, "");
    let matchStart = -1;
    let matchEnd = -1;
    if (normNeedle.length >= 2) {
      const nIdx = normFull.indexOf(normNeedle);
      if (nIdx !== -1) {
        matchStart = normToRaw[nIdx]!;
        matchEnd = normToRaw[nIdx + normNeedle.length - 1]! + 1;
      }
    }
    if (matchStart === -1) {
      for (const line of rawNeedle.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length >= 2)) {
        const normLine = line.replace(/\s+/g, "");
        const nIdx = normFull.indexOf(normLine);
        if (nIdx !== -1) {
          matchStart = normToRaw[nIdx]!;
          matchEnd = normToRaw[nIdx + normLine.length - 1]! + 1;
          break;
        }
      }
    }
    if (matchStart === -1) continue;

    // Wrap overlapping slices from back to front so offsets never shift.
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i]!;
      if (seg.end <= matchStart || seg.start >= matchEnd) continue;
      const localStart = Math.max(0, matchStart - seg.start);
      const localEnd = Math.min(seg.node.data.length, matchEnd - seg.start);
      if (localEnd <= localStart) continue;
      // Only wrap slices that contain visible non-whitespace characters
      // (avoids creating stray amber slivers in table gaps between <td>/<tr>).
      const slice = seg.node.data.slice(localStart, localEnd);
      if (!slice.trim()) continue;
      try {
        const range = document.createRange();
        range.setStart(seg.node, localStart);
        range.setEnd(seg.node, localEnd);
        const mark = document.createElement("mark");
        mark.className = "nd-artifact-hl";
        mark.dataset.commentId = c.id;
        mark.title = c.comment;
        range.surroundContents(mark);
      } catch {
        // Ignore unexpected DOM splits.
      }
    }
  }
}

export function ArtifactMarkdownPreview({ path, markdown, onOpenFile, onSubmitPrompt }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const allComments = useFileComments();
  const comments = useMemo(
    () =>
      allComments
        .filter((c) => c.path === path && c.snippet.trim() !== "")
        .map((c) => ({ id: c.id, quote: c.snippet, comment: c.comment, raw: c })),
    [allComments, path],
  );
  const [selectionBox, setSelectionBox] = useState<{
    quote: string;
    top: number;
    left: number;
    anchorBottom: number;
  } | null>(null);
  const [popoverTop, setPopoverTop] = useState<number>(48);
  const [marginBubbles, setMarginBubbles] = useState<
    Array<{ id: string; top: number; comment: string; raw: FileComment }>
  >([]);
  const [draftQuote, setDraftQuote] = useState<string | null>(null);
  const [draftComment, setDraftComment] = useState("");
  const [editingComment, setEditingComment] = useState<FileComment | null>(null);

  const showProceed = useMemo(() => isExecutableArtifact(path, markdown), [path, markdown]);
  const renderedMarkdown = useMemo(() => stripFrontMatter(markdown), [markdown]);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    applyCommentHighlights(root, comments);
    if (comments.length === 0) {
      setMarginBubbles([]);
      return;
    }
    const rRect = root.getBoundingClientRect();
    const next: Array<{ id: string; top: number; comment: string; raw: FileComment }> = [];
    for (const c of comments) {
      const mark = root.querySelector(`mark.nd-artifact-hl[data-comment-id="${c.id}"]`);
      if (!(mark instanceof HTMLElement)) continue;
      const mRect = mark.getBoundingClientRect();
      next.push({
        id: c.id,
        top: Math.max(8, mRect.top - rRect.top + root.scrollTop),
        comment: c.comment,
        raw: c.raw,
      });
    }
    next.sort((a, b) => a.top - b.top);
    for (let i = 1; i < next.length; i++) {
      if (next[i]!.top - next[i - 1]!.top < 28) {
        next[i]!.top = next[i - 1]!.top + 28;
      }
    }
    setMarginBubbles(next);
  }, [renderedMarkdown, comments]);

  const handleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const root = containerRef.current;
      if (!root) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionBox(null);
        const mark = (e.target as HTMLElement | null)?.closest("mark.nd-artifact-hl");
        const cid = mark?.getAttribute("data-comment-id");
        if (cid && mark) {
          const hit = comments.find((c) => c.id === cid)?.raw;
          if (hit) {
            const mRect = mark.getBoundingClientRect();
            const rRect = root.getBoundingClientRect();
            setPopoverTop(Math.max(12, mRect.bottom - rRect.top + root.scrollTop + 6));
            setEditingComment(hit);
            setDraftQuote(hit.snippet);
            setDraftComment(hit.comment);
          }
        }
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 2) {
        setSelectionBox(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) {
        setSelectionBox(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      setSelectionBox({
        quote: text.length > 220 ? `${text.slice(0, 220)}…` : text,
        top: Math.max(8, rect.top - rootRect.top + root.scrollTop - 34),
        left: Math.max(8, Math.min(rect.left - rootRect.left, Math.max(8, rootRect.width - 140))),
        anchorBottom: Math.max(12, rect.bottom - rootRect.top + root.scrollTop + 6),
      });
    },
    [comments],
  );

  const openCommentPopover = useCallback(() => {
    if (!selectionBox) return;
    setEditingComment(null);
    setPopoverTop(selectionBox.anchorBottom);
    setDraftQuote(selectionBox.quote);
    setDraftComment("");
    setSelectionBox(null);
    window.getSelection()?.removeAllRanges();
  }, [selectionBox]);

  const addComment = useCallback(() => {
    const text = draftComment.trim();
    if (!text) return;
    if (editingComment) {
      updateFileComment(editingComment.id, text);
    } else if (draftQuote) {
      addFileComment({
        path,
        startLine: 0,
        endLine: 0,
        snippet: draftQuote,
        comment: text,
      });
    }
    setEditingComment(null);
    setDraftQuote(null);
    setDraftComment("");
  }, [draftQuote, draftComment, editingComment, path]);

  const handleCommentKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        addComment();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        setEditingComment(null);
        setDraftQuote(null);
      }
    },
    [addComment],
  );

  const triggerProceed = useCallback(() => {
    if (!onSubmitPrompt) return;
    onSubmitPrompt(`请按文档 \`${path}\` 中的方案直接开始执行。`);
  }, [onSubmitPrompt, path]);

  return (
    <div className="nd-artifact-preview-shell">
      <div
        ref={containerRef}
        className="nd-md-preview nd-artifact-md-body"
        onMouseUp={handleMouseUp}
      >
        <MemoMarkdown text={renderedMarkdown} onOpenFile={onOpenFile} />

        {marginBubbles.map((b) => (
          <button
            key={b.id}
            type="button"
            className={`nd-artifact-margin-bubble${editingComment?.id === b.id ? " is-active" : ""}`}
            style={{ top: b.top }}
            title={b.comment}
            aria-label={`查看批注：${b.comment}`}
            onMouseUp={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setPopoverTop(Math.max(12, b.top + 26));
              setEditingComment(b.raw);
              setDraftQuote(b.raw.snippet);
              setDraftComment(b.raw.comment);
            }}
          >
            💬
          </button>
        ))}

        {selectionBox && !draftQuote ? (
          <button
            type="button"
            className="nd-artifact-selection-pill"
            style={{ top: selectionBox.top, left: selectionBox.left }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={openCommentPopover}
          >
            + 添加批注
          </button>
        ) : null}

        {draftQuote ? (
          <div
            className="nd-code-comment-popover nd-artifact-comment-popover-floating"
            style={{ top: popoverTop }}
            onMouseUp={(e) => e.stopPropagation()}
          >
          <div className="nd-code-comment-meta">
            <span>{editingComment ? "修改批注 · 点击正文高亮可编辑" : "添加批注"}</span>
          </div>
          <div className="nd-artifact-quote-preview" title={draftQuote}>
            “{draftQuote}”
          </div>
          <textarea
            className="nd-code-comment-input"
            rows={2}
            autoFocus
            placeholder="输入修改意见（⌘+Enter 添加）"
            value={draftComment}
            onChange={(e) => setDraftComment(e.target.value)}
            onKeyDown={handleCommentKeyDown}
          />
          <div className="nd-code-comment-actions">
            {editingComment ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  removeFileComment(editingComment.id);
                  setEditingComment(null);
                  setDraftQuote(null);
                }}
              >
                删除
              </button>
            ) : null}
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setEditingComment(null);
                setDraftQuote(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!draftComment.trim()}
              onClick={addComment}
            >
              {editingComment ? "保存修改" : "Add Comment"}
            </button>
          </div>
        </div>
      ) : null}
      </div>

      {showProceed && onSubmitPrompt ? (
        <div className="nd-artifact-footer">
          <div className="nd-artifact-footer-actions">
            <span className="nd-artifact-hint">划词选中任意段落可添加批注，自动汇入输入框</span>
            <span className="spacer" />
            <button type="button" className="nd-artifact-proceed-btn" onClick={triggerProceed}>
              Proceed ▶
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
