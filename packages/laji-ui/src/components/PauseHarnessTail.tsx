import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type MouseEvent } from "react";

import type { RunContinueReason } from "@laji/client-core/shared/run-continue";
import type { RunItem } from "@laji/client-core/shared/model";
import { composePrompt, partitionAttachmentPaths } from "@laji/client-core/shared/prompt";

import { useI18n } from "../i18n";
import type { WebviewI18n } from "../i18n";
import { buildPauseHarnessModel } from "../harness-stream-kind";
import { dataTransferFiles, dataTransferHasFiles } from "../paste-attach";
import { ComposerAttachments } from "./ComposerAttachments";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";
import { InlineImageCard } from "./InlineImageCard";

/** Shared empty default: a fresh `[]` each render would re-run the fold-open effect. */
const NO_ATTACHMENTS: string[] = [];

export interface PauseHarnessTailProps {
  reason: RunContinueReason;
  /** 中断原因的短标签：显示在 Pause 同一行，不放进下方的追加指示框。 */
  reasonDetail?: string;
  budget?: Pick<Extract<RunItem, { kind: "budgetLimit" }>, "used" | "max" | "limitKind">;
  /** Follow-up already sent from this checkpoint — shown only inside the fold. */
  savedFollowUp?: string;
  /**
   * Images that follow-up carried — read-only thumbnails in the fold.
   *
   * 它们不并回本轮顶部的用户气泡：`RunView.explicitPaths` 是整轮渲染的（`user-msg-images`），
   * 并回去就成了「在补充框里贴的图跑到了最上面那条旧气泡上」。
   */
  savedAttachments?: string[];
  /** When false, keep the row but hide Continue (historical checkpoint). */
  showContinueAction?: boolean;
  /** Already continued past this stop — show muted status beside the stop reason. */
  continued?: boolean;
  /**
   * Stage clipboard / dropped files under `.laji/paste/`; resolved to workspace paths.
   * Same host call the main composer uses. Omitted → the box stays text-only.
   */
  onPasteAttach?(files: File[], origin?: "paste" | "drop"): Promise<string[]>;
  onPasteAttachError?(message: string): void;
  onOpenAttachment?(path: string): void;
  loadAttachmentPreview?(path: string): Promise<string | null>;
  /** `mediaPaths` carries the images staged in this box (see `resumeRun`/`resumeBudget`). */
  onContinue?(followUpText?: string, mediaPaths?: string[]): void;
}

function pauseTitle(
  reason: RunContinueReason,
  budget: PauseHarnessTailProps["budget"],
  t: WebviewI18n["t"],
): string {
  if (reason === "budget" && budget) {
    const n = budget.max > 0 ? budget.max : budget.used;
    return budget.limitKind === "wall"
      ? t("budgetLimit.titleWall", { n: String(n) })
      : budget.limitKind === "turn"
        ? t("budgetLimit.titleTurns", { n: String(n) })
        : t("budgetLimit.titleTools", { n: String(n) });
  }
  if (reason === "cancelled") return t("continueWorking.title.cancelled");
  if (reason === "user_stopped") return t("continueWorking.title.userStopped");
  return t("continueWorking.title.stream");
}

/** Continue Working — Pause harness tail (fold for follow-up text). */
export function PauseHarnessTail({
  reason,
  reasonDetail,
  budget,
  savedFollowUp = "",
  savedAttachments = NO_ATTACHMENTS,
  showContinueAction = true,
  continued = false,
  onPasteAttach,
  onPasteAttachError,
  onOpenAttachment,
  loadAttachmentPreview,
  onContinue,
}: PauseHarnessTailProps) {
  const { t } = useI18n();
  const [foldOpen, setFoldOpen] = useState(() => savedFollowUp.trim().length > 0 || savedAttachments.length > 0);
  const [followUp, setFollowUp] = useState(savedFollowUp);
  /** Staged images/files for the next Continue; only reachable while the box is editable. */
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>([]);
  const [attachBusy, setAttachBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const blobPreviewRef = useRef<Map<string, string>>(new Map());
  const summaryDown = useRef<{ x: number; y: number } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setFollowUp(savedFollowUp);
  }, [savedFollowUp]);

  useEffect(() => {
    if (continued) setFollowUp(savedFollowUp);
  }, [continued, savedFollowUp]);

  /** 追加的图到了（发出去之后才有回执）就把折叠展开，否则「发了带图的补充」会看着什么都没发生。 */
  useEffect(() => {
    if (savedAttachments.length > 0) setFoldOpen(true);
  }, [savedAttachments.length]);

  const title = pauseTitle(reason, budget, t);
  /** 取消是终态行：没有折叠区、没有追加指示、没有「继续工作」。 */
  const cancelled = reason === "cancelled";
  const foldFollowUp = reason !== "stream_interrupted" && !cancelled;
  const streamInterrupted = reason === "stream_interrupted";
  /** After Continue, fold is read-only — typing here does not reach the model. */
  const followUpLocked = continued || !showContinueAction;
  const attachEnabled = onPasteAttach !== undefined && !followUpLocked;

  const releaseBlobPreview = useCallback((path: string) => {
    const url = blobPreviewRef.current.get(path);
    if (!url) return;
    URL.revokeObjectURL(url);
    blobPreviewRef.current.delete(path);
  }, []);

  useEffect(
    () => () => {
      for (const url of blobPreviewRef.current.values()) URL.revokeObjectURL(url);
      blobPreviewRef.current.clear();
    },
    [],
  );

  /** Local object URL first: instant, and it survives a host that cannot read the staged file back. */
  const resolveAttachmentPreview = useCallback(
    async (path: string): Promise<string | null> =>
      blobPreviewRef.current.get(path) ?? (loadAttachmentPreview ? loadAttachmentPreview(path) : null),
    [loadAttachmentPreview],
  );

  const attachTransferFiles = useCallback(
    async (files: File[], origin: "paste" | "drop" = "paste") => {
      if (!onPasteAttach || files.length === 0 || followUpLocked) return;
      setAttachBusy(true);
      try {
        const raw = await onPasteAttach(files, origin);
        // 失败的那一张是空串占位（宿主侧多张里允许部分失败）。
        const paths = raw.filter((path) => path !== "");
        if (paths.length === 0) return;
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const path = raw[i];
          if (!path || !file?.type.startsWith("image/")) continue;
          releaseBlobPreview(path);
          blobPreviewRef.current.set(path, URL.createObjectURL(file));
        }
        setAttachmentPaths((prev) => {
          const next = [...prev];
          for (const p of paths) if (!next.includes(p)) next.push(p);
          return next;
        });
      } catch (e) {
        onPasteAttachError?.(e instanceof Error ? e.message : String(e));
      } finally {
        setAttachBusy(false);
      }
    },
    [followUpLocked, onPasteAttach, onPasteAttachError, releaseBlobPreview],
  );

  const onPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = dataTransferFiles(e.clipboardData);
      if (files.length === 0 || !attachEnabled) return;
      e.preventDefault();
      void attachTransferFiles(files);
    },
    [attachEnabled, attachTransferFiles],
  );

  const onDragOver = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!attachEnabled || !dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      setDragOver(true);
    },
    [attachEnabled],
  );

  const onDragLeave = useCallback(() => setDragOver(false), []);

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      setDragOver(false);
      if (!attachEnabled) return;
      const files = dataTransferFiles(e.dataTransfer);
      if (files.length === 0) return;
      e.preventDefault();
      void attachTransferFiles(files, "drop");
    },
    [attachEnabled, attachTransferFiles],
  );

  const removeAttachment = useCallback(
    (path: string) => {
      releaseBlobPreview(path);
      setAttachmentPaths((prev) => prev.filter((p) => p !== path));
    },
    [releaseBlobPreview],
  );

  const fireContinue = useCallback(
    (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!onContinue) return;
      const fromDom = textareaRef.current?.value ?? followUp;
      const raw = foldFollowUp ? fromDom.trim() : "";
      const { mediaPaths, explicitPaths } = partitionAttachmentPaths(attachmentPaths);
      // 非图片附件与主输入框同口径：`@path` 拼进正文；图片只能走 `mediaPaths`。
      const text = composePrompt(raw, explicitPaths).trim();
      // 已发出就是已发出：`continued` 之后整块转只读，留着缩略图会看着像还没发。
      for (const path of attachmentPaths) releaseBlobPreview(path);
      setAttachmentPaths([]);
      onContinue(text.length > 0 ? text : undefined, mediaPaths.length > 0 ? mediaPaths : undefined);
    },
    [attachmentPaths, foldFollowUp, followUp, onContinue, releaseBlobPreview],
  );

  const foldPlaceholder =
    continued && savedFollowUp.trim().length === 0
      ? t("stream.pause.continuedEmptyHint")
      : t("stream.pause.followUpPlaceholder");
  /** 还等着你写（可从「继续工作」再发） / 已发出过的文字或图片：有一样才值得展开。 */
  const foldHasContent = savedFollowUp.trim().length > 0 || savedAttachments.length > 0;
  const showFold = foldFollowUp && (showContinueAction || foldHasContent);
  /** 只贴图的静默续跑（prompt = `continue`）没有正文，留个空输入框看着像出错了。 */
  const showFoldTextarea = showContinueAction || savedFollowUp.trim().length > 0;

  const pauseRow = (
    <HarnessStreamRow
      model={buildPauseHarnessModel({
        tagLabel: t(cancelled ? "stream.pause.tagCancelled" : "stream.pause.tag"),
        name: title,
        meta: reasonDetail?.trim() || undefined,
        ...(cancelled ? { icon: "stop" as const } : {}),
      })}
      failed={streamInterrupted}
      shimmerName={false}
      bodyClassName="harness-stream-body--pause-tail"
      trailing={
        <>
          {continued ? (
            <>
              <span className="harness-stream-sep">·</span>
              <span className="harness-stream-meta harness-stream-meta--pause-continued">
                {t("stream.pause.continuedMeta")}
              </span>
            </>
          ) : null}
          <span className="pause-tail-flex" aria-hidden />
          {showContinueAction && onContinue ? (
            <button type="button" className="harness-stream-continue-link" onClick={fireContinue}>
              {t("continueWorking.action")}
              <span className="harness-stream-continue-kbd" aria-hidden>
                ↵
              </span>
            </button>
          ) : null}
        </>
      }
    />
  );

  if (!showFold) {
    return (
      <div className="activity-stream">
        <div className="activity-stream-pause-tail" role="status">
          {pauseRow}
        </div>
      </div>
    );
  }

  return (
    <div className="activity-stream">
      <details
        className="activity-stream-pause-group activity-stream-pause-group--harness"
        open={foldOpen}
        onToggle={(e) => setFoldOpen(e.currentTarget.open)}
      >
        <summary
          className="activity-stream-pause-head"
          onPointerDown={(e) => {
            summaryDown.current = { x: e.clientX, y: e.clientY };
          }}
          onClick={(e) => {
            const start = summaryDown.current;
            summaryDown.current = null;
            if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) {
              e.preventDefault();
            }
          }}
        >
          {pauseRow}
          <Icon name="chevron" size={12} className="chev stream-row-lead" aria-hidden />
        </summary>
        <div
          className={`activity-stream-pause-body${dragOver ? " activity-stream-pause-body--drag" : ""}`}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {!followUpLocked ? (
            <ComposerAttachments
              paths={attachmentPaths}
              onRemove={removeAttachment}
              onOpen={(path) => onOpenAttachment?.(path)}
              loadPreview={resolveAttachmentPreview}
            />
          ) : savedAttachments.length > 0 ? (
            /* 只读缩略图必须占**发送前那排的同一个位置**：以前它放在文本框下面，
               一按发送图就往下跳一格（用户口径：「点发送位置就变了」）。 */
            <div className="activity-stream-pause-attachments">
              {savedAttachments.map((path) => (
                <InlineImageCard
                  key={path}
                  path={path}
                  loadPreview={loadAttachmentPreview}
                  onOpen={onOpenAttachment ? () => onOpenAttachment(path) : undefined}
                  variant="composer"
                />
              ))}
            </div>
          ) : null}
          {showFoldTextarea ? (
            <textarea
              ref={textareaRef}
              aria-label={t("stream.pause.followUpLabel")}
              aria-readonly={followUpLocked}
              placeholder={foldPlaceholder}
              rows={2}
              value={followUp}
              readOnly={followUpLocked}
              onChange={(e) => {
                if (followUpLocked) return;
                setFollowUp(e.target.value);
              }}
              onKeyDown={(e) => {
                if (!showContinueAction || !onContinue || followUpLocked) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  fireContinue(e as unknown as MouseEvent);
                }
              }}
              onPaste={onPaste}
              spellCheck
            />
          ) : null}
          {!showFoldTextarea ? (
            /** 只贴图的静默续跑：那句占位符 prompt 在 UI 上是被隐藏的，不解释一下就像丢了提示词。 */
            <p className="activity-stream-pause-hint">{t("stream.pause.continuedEmptyHint")}</p>
          ) : null}
          {attachBusy ? (
            <p className="activity-stream-pause-hint" aria-busy>
              {t("composer.attachments.loading")}
            </p>
          ) : null}
        </div>
      </details>
    </div>
  );
}
