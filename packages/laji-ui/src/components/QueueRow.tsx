import { useCallback, useEffect, useRef, useState } from "react";
import {
  composePrompt,
  composeReferenceFolders,
  extractMentionPaths,
  isImagePath,
  parseReferenceFolderEntries,
  splitReferenceFolderBlock,
  stripAttachmentMentions,
  type ReferenceFolderEntry,
} from "@laji/client-core/shared/prompt";

import { queuePreviewText, type QueuedComposerPayload } from "../composer-queue";
import { extractFileCommentsFromPrompt, formatCommentSnippet, type ParsedPromptComment } from "../file-comments";
import { blobFromUrl } from "../image-actions";
import { dataTransferFiles, dataTransferHasFiles, defaultPasteName, htmlDataImageUrls } from "../paste-attach";
import {
  extractQuoteItemsFromPrompt,
  formatQuotesPrompt,
  locateQuoteInConversation,
  type ParsedQuote,
} from "../quote-selection";
import { useT } from "../i18n";
import { FileTypeBadge } from "./FileTypeBadge";
import { Icon } from "./Icon";
import { TaskStartBtn } from "./TaskActionBtn";

interface Props {
  item: QueuedComposerPayload;
  canStart: boolean;
  onStart(id: number): void;
  onRemove(id: number): void;
  onUpdate(id: number, prompt: string, attachedPaths: string[]): void;
  /** 图片缩略图加载器（宿主提供）；缺失时只能显示占位。 */
  loadPreview?: (path: string) => Promise<string | null>;
  /** 宿主的粘贴/拖拽落盘通道（与主输入框共用）；缺省时编辑态收不了新附件。 */
  onPasteAttach?: (files: File[], origin?: "paste" | "drop", extraPaths?: string[]) => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
}

/** One queued follow-up — editable text + attachments, icon start / remove. */
export function QueueRow({
  item,
  canStart,
  onStart,
  onRemove,
  onUpdate,
  loadPreview,
  onPasteAttach,
  onPasteAttachError,
}: Props) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.prompt);
  /** 编辑中的附件列表：粘贴 / 拖拽 / 移除都先进这里，提交时才写回队列。 */
  const [paths, setPaths] = useState<string[]>([]);
  /** 引用目录 / 引用 / 批注：编辑态的可变副本（× 整组移除），提交时按 composer 顺序重组。 */
  const [refs, setRefs] = useState<ReferenceFolderEntry[]>([]);
  const [quotes, setQuotes] = useState<ParsedQuote[]>([]);
  const [comments, setComments] = useState<ParsedPromptComment[]>([]);
  const [attachBusy, setAttachBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /**
   * 排队项要显示自己的附件：图片走 `mediaPaths`（发送用的权威来源），文件附件被
   * `composePrompt` 拼进了正文，只能靠入队时的快照还原。老条目没有快照时退回图片列表。
   */
  /** 排队项的附件全集（入队快照 + 正文里还挂着的 mention 兜底），展示与编辑都用它。 */
  const attachments = attachmentListFor(item);
  /** 引用目录 / 批注 / 引用只存在于 prompt 文本里：chip 行展示，编辑态可移除，保存时重组。 */
  const ctx = parseQueueContext(item.prompt);
  /** 重建引用目录块时沿用原 header，不靠 i18n 重猜。 */
  const refsHeader = ctx.refsHeader;
  /** 非编辑态的一行预览：附件 mention、引用目录块、批注与引用都是 chip 的活，不在文字里出现。 */
  const preview = queuePreviewText(stripAttachmentMentions(ctx.body, attachments).trim());

  /** 把编辑态全部状态复位成条目当前值：进入编辑前、Esc、清空取消共用。 */
  const resetEdit = useCallback(() => {
    const c = parseQueueContext(item.prompt);
    setDraft(stripAttachmentMentions(c.body, attachmentListFor(item)).trim());
    setPaths(attachmentListFor(item));
    setRefs(c.refEntries);
    setQuotes(c.quotes);
    setComments(c.comments);
  }, [item]);

  useEffect(() => {
    if (!editing) resetEdit();
  }, [item, editing, resetEdit]);

  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing]);

  const commitEdit = () => {
    const trimmed = draft.trim();
    if (!trimmed && paths.length === 0 && refs.length === 0 && quotes.length === 0 && comments.length === 0) {
      resetEdit();
      setEditing(false);
      return;
    }
    // 编辑态正文不带附件 mention（chip 才是附件本体），与 composer 同口径：
    // 新敲的 @path 收编成附件，提交时统一把文件附件 compose 回正文尾部。
    const typed = extractMentionPaths(trimmed);
    const finalPaths = [...new Set([...paths, ...typed])];
    const text = typed.length > 0 ? stripAttachmentMentions(trimmed, typed).trim() : trimmed;
    // 与 composer 发送时的段落顺序一致：正文 → 引用目录块 → 引用 → 批注。
    const parts: string[] = [];
    const composed = composePrompt(text, finalPaths.filter((p) => !isImagePath(p)));
    if (composed !== "") parts.push(composed);
    if (refs.length > 0) parts.push(referenceBlock(refsHeader, refs));
    if (quotes.length > 0) {
      parts.push(
        formatQuotesPrompt(
          quotes.map((q) => ({ id: "queue-quote", text: q.text, ...(q.comment ? { comment: q.comment } : {}) })),
        ),
      );
    }
    if (comments.length > 0) parts.push(comments.map(formatParsedComment).join("\n\n"));
    const prompt = parts.join("\n\n");
    if (prompt !== item.prompt || !pathListEqual(finalPaths, attachments)) {
      onUpdate(item.id, prompt, finalPaths);
    }
    setEditing(false);
  };

  const onEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commitEdit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      resetEdit();
      setEditing(false);
    }
  };

  const addPaths = (incoming: readonly string[]) => {
    setPaths((prev) => {
      const next = [...prev];
      for (const p of incoming) if (p && !next.includes(p)) next.push(p);
      return next;
    });
  };

  const removePath = (path: string) => {
    setPaths((prev) => prev.filter((p) => p !== path));
  };

  const attachFiles = async (files: File[], origin: "paste" | "drop") => {
    if (!onPasteAttach || files.length === 0 || attachBusy) return;
    setAttachBusy(true);
    try {
      const saved = await onPasteAttach(files, origin, []);
      addPaths(saved.filter((p) => p !== ""));
    } catch (e) {
      onPasteAttachError?.(e instanceof Error ? e.message : String(e));
    } finally {
      setAttachBusy(false);
    }
  };

  const onEditPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = dataTransferFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void attachFiles(files, "paste");
      return;
    }
    // 网页里复制来的内嵌图片走 html data URL，和主输入框同口径转成附件。
    const html = e.clipboardData.getData("text/html");
    const urls = html ? htmlDataImageUrls(html) : [];
    if (urls.length === 0) return;
    e.preventDefault();
    void (async () => {
      const built: File[] = [];
      for (const [i, url] of urls.entries()) {
        try {
          const blob = await blobFromUrl(url);
          built.push(new File([blob], defaultPasteName(blob.type, i), { type: blob.type }));
        } catch {
          // 取不到的图源就跳过
        }
      }
      if (built.length > 0) void attachFiles(built, "paste");
    })();
  };

  const onEditDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    const files = dataTransferFiles(e.dataTransfer);
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    void attachFiles(files, "drop");
  };

  const onEditDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
    if (dataTransferHasFiles(e.dataTransfer)) e.preventDefault();
  };

  return (
    <div className="queue-row">
      <span className="queue-lead" aria-hidden="true" />
      <div className="queue-main">
        {editing ? (
          <>
            {refs.length > 0 || comments.length > 0 || quotes.length > 0 ? (
              <QueueContextEditRow
                refs={refs}
                comments={comments}
                quotes={quotes}
                onRemoveRefs={() => setRefs([])}
                onRemoveComments={() => setComments([])}
                onRemoveQuotes={() => setQuotes([])}
              />
            ) : null}
            {paths.length > 0 ? <QueueAttachments paths={paths} loadPreview={loadPreview} onRemove={removePath} /> : null}
            <textarea
              ref={textareaRef}
              className="queue-edit"
              value={draft}
              rows={1}
              onChange={(e) => {
                setDraft(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height = `${e.target.scrollHeight}px`;
              }}
              onBlur={commitEdit}
              onKeyDown={onEditKeyDown}
              onPaste={onEditPaste}
              onDragOver={onEditDragOver}
              onDrop={onEditDrop}
              aria-label={t("composer.queue.edit")}
            />
          </>
        ) : (
          <>
            {ctx.refEntries.length > 0 || ctx.comments.length > 0 || ctx.quotes.length > 0 ? (
              <QueueContextChips refs={ctx.refEntries} comments={ctx.comments} quotes={ctx.quotes} />
            ) : null}
            {preview ? (
              <div className="queue-text" title={item.prompt}>
                {preview}
              </div>
            ) : (
              <div className="queue-text" title={item.prompt} />
            )}
          </>
        )}
        {!editing && attachments.length > 0 ? (
          <QueueAttachments paths={attachments} loadPreview={loadPreview} />
        ) : null}
      </div>
      <div className="queue-actions">
        {!editing ? (
          <button
            type="button"
            className="icon-btn queue-edit-btn"
            title={t("composer.queue.edit")}
            aria-label={t("composer.queue.edit")}
            onClick={() => setEditing(true)}
          >
            <Icon name="pencil" size={13} />
          </button>
        ) : null}
        <TaskStartBtn className="queue-start-btn" disabled={!canStart || editing} onClick={() => onStart(item.id)} />
        <button
          type="button"
          className="icon-btn queue-remove-btn"
          title={t("composer.queue.remove")}
          aria-label={t("composer.queue.remove")}
          onClick={() => onRemove(item.id)}
        >
          <Icon name="trash" size={13} />
        </button>
      </div>
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function pathListEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

/** 排队项的附件全集：入队快照 + 正文里的 `@path` mention（老条目没有快照时靠它兜底）。 */
function attachmentListFor(item: QueuedComposerPayload): string[] {
  const base = item.attachedPaths?.length ? item.attachedPaths : (item.options.mediaPaths ?? []);
  return [...new Set([...base, ...extractMentionPaths(item.prompt)])];
}

/** 排队 prompt 的段落拆解：正文 / 引用目录（含 header 与条目）/ 引用 / 批注。 */
interface QueueContext {
  refsHeader: string;
  refEntries: ReferenceFolderEntry[];
  comments: ParsedPromptComment[];
  quotes: ParsedQuote[];
  /** 引用目录块、引用与批注全剥掉后的正文（附件 mention 另行处理）。 */
  body: string;
}

/**
 * composer 发送时的段落顺序是 正文 → 引用目录块 → 引用 → 批注（`buildSendPayload`），
 * 这里按同样的可剥离单位拆开：chip 展示、编辑态移除、保存重组共用这一份结果。
 */
function parseQueueContext(prompt: string): QueueContext {
  const { block } = splitReferenceFolderBlock(prompt);
  const noComments = extractFileCommentsFromPrompt(prompt);
  const noQuotes = extractQuoteItemsFromPrompt(noComments.body);
  return {
    refsHeader: block === "" ? "" : referenceBlockHeader(block),
    refEntries: block === "" ? [] : parseReferenceFolderEntries(prompt).entries,
    comments: noComments.comments,
    quotes: noQuotes.quotes,
    body: noQuotes.body,
  };
}

/** 从原块里抽出 header 行：重建块时沿用原文，不靠 i18n 重猜。 */
function referenceBlockHeader(block: string): string {
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("<") || line.startsWith("- ")) continue;
    return line;
  }
  return "";
}

/** 按剩余条目重建引用目录块（header / 读写标注跟原块一致）。 */
function referenceBlock(header: string, entries: readonly ReferenceFolderEntry[]): string {
  return composeReferenceFolders(
    "",
    header,
    entries.map((e) => e.path),
    entries.flatMap((e) => (e.mode ? [{ path: e.path, mode: e.mode }] : [])),
  ).trim();
}

/** `formatFileCommentsPrompt` 的解析侧逆操作：剥出来的批注原样拼回 prompt 文本。 */
function formatParsedComment(c: ParsedPromptComment): string {
  const head = `[批注 ${c.path} ${c.range}] ${c.comment}`;
  return c.quote ? `${head}\n引用：${c.quote}` : head;
}

/** 排队行的附件缩略：图片给 40px 缩略图，其余给文件名 chip；编辑态带 × 移除。 */
function QueueAttachments({
  paths,
  loadPreview,
  onRemove,
}: {
  paths: string[];
  loadPreview?: (path: string) => Promise<string | null>;
  onRemove?: (path: string) => void;
}) {
  const t = useT();
  const images = paths.filter(isImagePath);
  const files = paths.filter((p) => !isImagePath(p));

  return (
    <div className="queue-attachments" aria-label={t("composer.queue.attachments.aria")}>
      {images.map((path) => (
        <QueueImageThumb key={path} path={path} loadPreview={loadPreview} onRemove={onRemove} />
      ))}
      {files.map((path) => (
        <span key={path} className="queue-attach-chip" title={path} data-attachment-path={path}>
          <FileTypeBadge path={path} />
          <span className="queue-attach-name">{basename(path)}</span>
          {onRemove ? <QueueAttachRemove onRemove={() => onRemove(path)} /> : null}
        </span>
      ))}
    </div>
  );
}

/** 编辑态附件的 ×：按住时不抢 textarea 焦点，否则 onBlur 的提交会先关掉编辑。 */
function QueueAttachRemove({ onRemove }: { onRemove(): void }) {
  const t = useT();
  return (
    <button
      type="button"
      className="queue-attach-remove"
      title={t("composer.queue.attach.remove")}
      aria-label={t("composer.queue.attach.remove")}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onRemove}
    >
      <Icon name="x" size={9} />
    </button>
  );
}

function QueueImageThumb({
  path,
  loadPreview,
  onRemove,
}: {
  path: string;
  loadPreview?: (path: string) => Promise<string | null>;
  onRemove?: (path: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!loadPreview) {
      setUrl(null);
      return;
    }
    let cancelled = false;
    void loadPreview(path).then(
      (previewUrl) => {
        if (!cancelled) setUrl(previewUrl);
      },
      () => {
        if (!cancelled) setUrl(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loadPreview, path]);

  return (
    <span className="queue-attach-thumb-wrap" title={path} data-attachment-path={path}>
      <span className="queue-attach-thumb">{url ? <img src={url} alt={basename(path)} /> : <Icon name="attach" size={12} />}</span>
      {onRemove ? <QueueAttachRemove onRemove={() => onRemove(path)} /> : null}
    </span>
  );
}

/** 非编辑态的上下文 chip 行：与历史气泡同款只读 chip，点击弹层看明细。 */
function QueueContextChips({
  refs,
  comments,
  quotes,
}: {
  refs: readonly ReferenceFolderEntry[];
  comments: readonly ParsedPromptComment[];
  quotes: readonly ParsedQuote[];
}) {
  const t = useT();
  const [open, setOpen] = useState<"refs" | "comments" | "quotes" | null>(null);
  const toggle = (key: "refs" | "comments" | "quotes") => setOpen((v) => (v === key ? null : key));
  const commentGroups = new Map<string, ParsedPromptComment[]>();
  for (const c of comments) {
    const list = commentGroups.get(c.path);
    if (list) list.push(c);
    else commentGroups.set(c.path, [c]);
  }
  return (
    <div className="queue-context-row">
      {comments.length > 0 ? (
        <div className="composer-comments-anchor">
          {open === "comments" ? (
            <div className="composer-comments-popover" role="dialog" aria-label="文件批注列表">
              {[...commentGroups].map(([filePath, list]) => (
                <div key={filePath} className="composer-comments-group">
                  <div className="composer-comments-file">
                    <span className="composer-comments-filename" title={filePath}>
                      {basename(filePath)}
                    </span>
                    <span className="composer-comments-count">{list.length}</span>
                  </div>
                  {list.map((c, idx) => {
                    const snippet = c.quote ? formatCommentSnippet(c.quote) : "";
                    return (
                      <div key={`${filePath}-${idx}`} className="composer-comments-item">
                        <div className="composer-comments-item-head">
                          <span className="composer-comments-line">{c.range}</span>
                        </div>
                        {snippet ? <div className="composer-comments-snippet">{snippet}</div> : null}
                        <div className="composer-comments-text">{c.comment}</div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : null}
          <div className="ctx-chip-wrap on composer-comments-chip">
            <button type="button" className="ctx-chip-main" aria-expanded={open === "comments"} onClick={() => toggle("comments")}>
              <Icon name="message" size={11} /> {comments.length} {comments.length === 1 ? "Comment" : "Comments"}
            </button>
          </div>
        </div>
      ) : null}
      {quotes.length > 0 ? (
        <div className="composer-comments-anchor">
          {open === "quotes" ? (
            <div className="composer-comments-popover" role="dialog" aria-label={t("quote.listAria")}>
              {quotes.map((q, idx) => (
                <div key={idx} className="composer-comments-item">
                  <div className="composer-comments-item-head">
                    <span className="composer-comments-line">{`#${idx + 1}`}</span>
                  </div>
                  <button
                    type="button"
                    className="user-msg-quote-text user-msg-quote-text-btn"
                    title={t("quote.locate")}
                    onClick={() => {
                      locateQuoteInConversation(q.text);
                      setOpen(null);
                    }}
                  >
                    {q.text}
                  </button>
                  {q.comment ? <div className="composer-quote-comment-display">{q.comment}</div> : null}
                </div>
              ))}
            </div>
          ) : null}
          <div className="ctx-chip-wrap on composer-comments-chip">
            <button type="button" className="ctx-chip-main" aria-expanded={open === "quotes"} onClick={() => toggle("quotes")}>
              {"❝"} {quotes.length} {quotes.length === 1 ? "Quote" : "Quotes"}
            </button>
          </div>
        </div>
      ) : null}
      {refs.length > 0 ? (
        <div className="composer-comments-anchor">
          {open === "refs" ? (
            <div className="composer-comments-popover" role="dialog" aria-label={t("composer.sandbox.dirs.head")}>
              {refs.map((dir) => (
                <div key={dir.path} className="composer-comments-file">
                  <span className="composer-comments-filename" title={dir.path}>
                    {basename(dir.path)}
                  </span>
                  {dir.mode ? (
                    <span className="composer-comments-line composer-comments-dir-mode">
                      {dir.mode === "write" ? t("composer.sandbox.dirs.write") : t("composer.sandbox.dirs.read")}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          <div className="ctx-chip-wrap on composer-comments-chip">
            <button type="button" className="ctx-chip-main" aria-expanded={open === "refs"} onClick={() => toggle("refs")}>
              <Icon name="folder" size={11} /> {refs.length} {refs.length === 1 ? "Folder" : "Folders"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** 编辑态的上下文 chip：× 移除整组（批注 / 引用的来源在编辑器选区，排队态不支持新增）。 */
function QueueContextEditRow({
  refs,
  comments,
  quotes,
  onRemoveRefs,
  onRemoveComments,
  onRemoveQuotes,
}: {
  refs: readonly ReferenceFolderEntry[];
  comments: readonly ParsedPromptComment[];
  quotes: readonly ParsedQuote[];
  onRemoveRefs(): void;
  onRemoveComments(): void;
  onRemoveQuotes(): void;
}) {
  return (
    <div className="queue-context-row">
      {refs.length > 0 ? (
        <span className="ctx-chip-wrap on composer-comments-chip">
          <span className="ctx-chip-main">
            <Icon name="folder" size={11} /> {refs.length} {refs.length === 1 ? "Folder" : "Folders"}
          </span>
          <QueueAttachRemove onRemove={onRemoveRefs} />
        </span>
      ) : null}
      {comments.length > 0 ? (
        <span className="ctx-chip-wrap on composer-comments-chip">
          <span className="ctx-chip-main">
            <Icon name="message" size={11} /> {comments.length} {comments.length === 1 ? "Comment" : "Comments"}
          </span>
          <QueueAttachRemove onRemove={onRemoveComments} />
        </span>
      ) : null}
      {quotes.length > 0 ? (
        <span className="ctx-chip-wrap on composer-comments-chip">
          <span className="ctx-chip-main">
            {"❝"} {quotes.length} {quotes.length === 1 ? "Quote" : "Quotes"}
          </span>
          <QueueAttachRemove onRemove={onRemoveQuotes} />
        </span>
      ) : null}
    </div>
  );
}
