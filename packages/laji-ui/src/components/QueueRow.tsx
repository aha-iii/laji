import { useCallback, useEffect, useRef, useState } from "react";

import type { QueuedComposerPayload } from "../composer-queue";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { TaskStartBtn } from "./TaskActionBtn";

interface Props {
  item: QueuedComposerPayload;
  canStart: boolean;
  onStart(id: number): void;
  onRemove(id: number): void;
  onUpdate(id: number, prompt: string): void;
}

/** One queued follow-up — editable text, icon start / remove. */
export function QueueRow({ item, canStart, onStart, onRemove, onUpdate }: Props) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.prompt);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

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
      ) : (
        <div className="queue-text" title={item.prompt}>
          {item.preview}
        </div>
      )}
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
