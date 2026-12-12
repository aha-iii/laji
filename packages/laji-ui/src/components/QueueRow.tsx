import { useCallback, useEffect, useRef, useState } from "react";
import { isImagePath } from "@laji/client-core/shared/prompt";

import type { QueuedComposerPayload } from "../composer-queue";
import { useT } from "../i18n";
import { FileTypeBadge } from "./FileTypeBadge";
import { Icon } from "./Icon";
import { TaskStartBtn } from "./TaskActionBtn";

interface Props {
  item: QueuedComposerPayload;
  canStart: boolean;
  onStart(id: number): void;
  onRemove(id: number): void;
  onUpdate(id: number, prompt: string): void;
  /** 图片缩略图加载器（宿主提供）；缺失时只能显示占位。 */
  loadPreview?: (path: string) => Promise<string | null>;
}

/** One queued follow-up — editable text, icon start / remove. */
export function QueueRow({ item, canStart, onStart, onRemove, onUpdate, loadPreview }: Props) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.prompt);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /**
   * 排队项要显示自己的附件：图片走 `mediaPaths`（发送用的权威来源），文件附件被
   * `composePrompt` 拼进了正文，只能靠入队时的快照还原。老条目没有快照时退回图片列表。
   */
  const attachments = item.attachedPaths?.length ? item.attachedPaths : (item.options.mediaPaths ?? []);

  useEffect(() => {
    if (!editing) setDraft(item.prompt);
  }, [item.prompt, editing]);

  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing]);

  const commitEdit = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setDraft(item.prompt);
      setEditing(false);
      return;
    }
    if (trimmed !== item.prompt) onUpdate(item.id, trimmed);
    setEditing(false);
  }, [draft, item.id, item.prompt, onUpdate]);

  const onEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commitEdit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setDraft(item.prompt);
      setEditing(false);
    }
  };

  return (
    <div className="queue-row">
      <span className="queue-lead" aria-hidden="true" />
      <div className="queue-main">
        {editing ? (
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
            aria-label={t("composer.queue.edit")}
          />
        ) : item.preview ? (
          <div className="queue-text" title={item.prompt}>
            {item.preview}
          </div>
        ) : attachments.length > 0 ? (
          <div className="queue-text queue-text-muted">{t("composer.queue.attachmentsOnly")}</div>
        ) : (
          <div className="queue-text" title={item.prompt} />
        )}
        {attachments.length > 0 ? <QueueAttachments paths={attachments} loadPreview={loadPreview} /> : null}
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

/** 排队行的附件缩略：图片给 40px 缩略图，其余给文件名 chip（纯展示，不在行内移除）。 */
function QueueAttachments({
  paths,
  loadPreview,
}: {
  paths: string[];
  loadPreview?: (path: string) => Promise<string | null>;
}) {
  const t = useT();
  const images = paths.filter(isImagePath);
  const files = paths.filter((p) => !isImagePath(p));

  return (
    <div className="queue-attachments" aria-label={t("composer.queue.attachments.aria")}>
      {images.map((path) => (
        <QueueImageThumb key={path} path={path} loadPreview={loadPreview} />
      ))}
      {files.map((path) => (
        <span key={path} className="queue-attach-chip" title={path} data-attachment-path={path}>
          <FileTypeBadge path={path} />
          <span className="queue-attach-name">{basename(path)}</span>
        </span>
      ))}
    </div>
  );
}

function QueueImageThumb({
  path,
  loadPreview,
}: {
  path: string;
  loadPreview?: (path: string) => Promise<string | null>;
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
    <span className="queue-attach-thumb" title={path} data-attachment-path={path}>
      {url ? <img src={url} alt={basename(path)} /> : <Icon name="attach" size={12} />}
    </span>
  );
}
