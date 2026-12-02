// Schedule-form composer chrome: the same text layer and toolbar as the home/chat composer.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AUTO_MODEL_ID, DAEMON_DEFAULT_MODEL_ID } from "@laji/client-core/shared/model";
import type {
  ComposerConnectorOption,
  ComposerExpertOption,
  ComposerSkillOption,
  ModelOption,
  UiMode,
} from "@laji/client-core/shared/model";
import { extractMentionPaths, mentionAtCursor, stripMentions } from "@laji/client-core/shared/prompt";
import type { UiMemoryPolicy, UiSandboxScope } from "@laji/client-core/shared/run-policy";
import { ComposerAddMenu, type ComposerAddPanel } from "@laji/ui/components/ComposerAddMenu";
import { ComposerAttachments } from "@laji/ui/components/ComposerAttachments";
import type { ComposerExpertMarketOption } from "@laji/ui/components/ComposerExpertsFlyout";
import { ComposerMemoryToggle } from "@laji/ui/components/ComposerMemoryToggle";
import { ComposerModePicker } from "@laji/ui/components/ComposerModePicker";
import { ComposerPicker } from "@laji/ui/components/ComposerPicker";
import { ComposerSandboxToggles } from "@laji/ui/components/ComposerSandboxToggles";
import { ComposerToolCounts, type ComposerCountExpert } from "@laji/ui/components/ComposerToolStrip";
import type { ComposerToolKind } from "@laji/ui/components/ComposerToolMenu";
import { useComposerHidden } from "@laji/ui/components/composerPrefs";
import { Icon } from "@laji/ui/components/Icon";
import { MentionPicker } from "@laji/ui/components/MentionPicker";
import { useT } from "@laji/ui/i18n";
import { dataTransferFiles, dataTransferHasFiles } from "@laji/ui/paste-attach";
import type { PickedFile } from "@laji/ui/state";
import { claimPickedFile } from "@laji/ui/composer-drafts";
import { useMentionSearch, useMentionSelection } from "@laji/ui/useMentionSearch";

import type { JobComposerPick } from "../automation/automation-model";

const MAX_ROWS = 10;
const FALLBACK_LINE_HEIGHT_PX = 18;
const TEXTAREA_VERTICAL_PADDING_PX = 12;

interface Props {
  value: string;
  placeholder: string;
  pick: JobComposerPick;
  models: ModelOption[];
  /** 任务未选模型时展示/回退用（通常为主 Composer 当前模型）。 */
  fallbackModelId: string;
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  experts?: ComposerExpertOption[];
  marketExperts?: ComposerExpertMarketOption[];
  pickedFile: PickedFile | null;
  /** 表单目前没有只读场景；保留 disabled 以便宿主后续复用。 */
  disabled?: boolean;
  onPickFile(): void;
  onPasteAttach?(files: File[]): Promise<string[]>;
  onPasteAttachError?(message: string): void;
  onOpenAttachment?(path: string): void;
  loadAttachmentPreview?(path: string): Promise<string | null>;
  onMemoryPolicyChange(policy: UiMemoryPolicy): void;
  onOpenMemorySettings?(): void;
  onInstallExpert?(id: string): void;
  onUploadSkill?(): void;
  onUploadExpert?(): void;
  onManageSkills?(): void;
  onManageConnectors?(): void;
  onManageExperts?(): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  onOpenSettings?(): void;
  efforts?: Record<string, number>;
  onEffortChange?(modelId: string, budget: number): void;
  contexts?: Record<string, number>;
  onContextChange?(modelId: string, tokens: number): void;
  globalEffort?: number;
  onGlobalEffortChange?(budget: number): void;
  onPrompt(value: string): void;
  onPick(pick: JobComposerPick): void;
}

export function AutomationComposerBar({
  value,
  placeholder,
  pick,
  models,
  fallbackModelId,
  skills = [],
  connectors = [],
  experts = [],
  marketExperts = [],
  pickedFile,
  disabled = false,
  onPickFile,
  onPasteAttach,
  onPasteAttachError,
  onOpenAttachment,
  loadAttachmentPreview,
  onMemoryPolicyChange,
  onOpenMemorySettings,
  onInstallExpert,
  onUploadSkill,
  onUploadExpert,
  onManageSkills,
  onManageConnectors,
  onManageExperts,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onOpenExpertDetail,
  onOpenSettings,
  efforts,
  onEffortChange,
  contexts,
  onContextChange,
  globalEffort,
  onGlobalEffortChange,
  onPrompt,
  onPick,
}: Props) {
  const t = useT();
  const hidden = useComposerHidden();
  const [cursor, setCursor] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [addPanel, setAddPanel] = useState<ComposerAddPanel>("root");
  const [dragOver, setDragOver] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCursor = useRef<number | null>(null);
  /**
   * 落盘期间 `canEdit` 为 false，输入框会带上 `disabled`：浏览器在元素恢复可用的那一刻把
   * 焦点退回 body，而这期间任何 `focus()` 都是空转（元素还禁用着）。不把焦点还回来，粘贴完
   * 就直接回车是送不出去的，得先点一下输入框 —— 这里记下粘贴/拖拽前焦点本来在不在输入框上，
   * 等它重新可用后再还原。
   */
  const refocusAfterAttach = useRef(false);
  /** Paste/drop 后即时缩略图（Object URL）；落盘后再走 loadAttachmentPreview。 */
  const blobPreviewRef = useRef<Map<string, string>>(new Map());

  const inputBlocked = disabled || pasteBusy;
  /** 与主 Composer 的 canEdit 等价 */
  const canEdit = !inputBlocked;

  const mention = mentionAtCursor(value, cursor);
  const mentionOpen = mention !== null;
  const { paths: mentionPaths, loading: mentionLoading, error: mentionError } = useMentionSearch(
    mentionOpen,
    mention?.query ?? "",
  );
  const [mentionIndex, setMentionIndex] = useMentionSelection(mentionPaths.length, mention?.query ?? "", mentionOpen);

  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const line = parseFloat(getComputedStyle(el).lineHeight) || FALLBACK_LINE_HEIGHT_PX;
    el.style.height = `${Math.min(el.scrollHeight, line * MAX_ROWS + TEXTAREA_VERTICAL_PADDING_PX)}px`;
  }, []);
  useEffect(resize, [value, resize, pick.attachmentPaths.length]);

  useEffect(() => {
    const el = ref.current;
    if (el && pendingCursor.current !== null) {
      el.setSelectionRange(pendingCursor.current, pendingCursor.current);
      pendingCursor.current = null;
      el.focus();
    }
  }, [value]);

  useEffect(() => {
    // 依赖 `inputBlocked` 而不是 `pasteBusy`：宿主在这期间又把 `disabled` 抬起来时，
    // 解锁那一刻同样要把焦点还回去。
    if (inputBlocked || !refocusAfterAttach.current) return;
    refocusAfterAttach.current = false;
    ref.current?.focus();
  }, [inputBlocked]);

  const releaseBlobPreview = useCallback((path: string) => {
    const url = blobPreviewRef.current.get(path);
    if (!url) return;
    URL.revokeObjectURL(url);
    blobPreviewRef.current.delete(path);
  }, []);

  useEffect(
    () => () => {
      for (const url of blobPreviewRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      blobPreviewRef.current.clear();
    },
    [],
  );

  const resolveAttachmentPreview = useCallback(
    async (path: string): Promise<string | null> => {
      const local = blobPreviewRef.current.get(path);
      if (local) return local;
      if (!loadAttachmentPreview) return null;
      return loadAttachmentPreview(path);
    },
    [loadAttachmentPreview],
  );

  const addAttachmentPaths = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) return;
      const next = [...pick.attachmentPaths];
      for (const p of paths) {
        if (!next.includes(p)) next.push(p);
      }
      onPick({ ...pick, attachmentPaths: next });
    },
    [pick, onPick],
  );

  const removeAttachment = useCallback(
    (path: string) => {
      releaseBlobPreview(path);
      onPick({ ...pick, attachmentPaths: pick.attachmentPaths.filter((p) => p !== path) });
    },
    [pick, onPick, releaseBlobPreview],
  );

  useEffect(() => {
    // 一次性事件：与主 Composer 共用同一份模块级领取状态，重新挂载的实例不会重复消费。
    if (!pickedFile || !claimPickedFile(pickedFile.id)) return;
    addAttachmentPaths([pickedFile.path]);
    ref.current?.focus();
  }, [pickedFile, addAttachmentPaths]);

  const onTextChange = useCallback(
    (next: string, nextCursor?: number) => {
      const paths = extractMentionPaths(next);
      if (paths.length > 0) {
        addAttachmentPaths(paths);
        onPrompt(stripMentions(next));
      } else {
        onPrompt(next);
      }
      if (nextCursor !== undefined) setCursor(nextCursor);
    },
    [addAttachmentPaths, onPrompt],
  );

  const syncCursor = useCallback(() => {
    const el = ref.current;
    if (el) setCursor(el.selectionStart);
  }, []);

  const applyMentionPick = useCallback(
    (path: string) => {
      if (!mention) return;
      const before = value.slice(0, mention.start);
      const after = value.slice(mention.end);
      const next = `${before}${after}`.replace(/[ \t]{2,}/g, " ");
      onPrompt(next);
      pendingCursor.current = before.length;
      setCursor(before.length);
      addAttachmentPaths([path]);
    },
    [mention, value, addAttachmentPaths, onPrompt],
  );

  const attachTransferFiles = useCallback(
    async (files: File[]) => {
      if (!onPasteAttach || files.length === 0 || inputBlocked) return false;
      refocusAfterAttach.current = document.activeElement === ref.current;
      setPasteBusy(true);
      try {
        const paths = await onPasteAttach(files);
        if (paths.length === 0) return false;
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const path = paths[i];
          if (!path || !file?.type.startsWith("image/")) continue;
          releaseBlobPreview(path);
          blobPreviewRef.current.set(path, URL.createObjectURL(file));
        }
        addAttachmentPaths(paths);
        return true;
      } catch (e) {
        onPasteAttachError?.(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setPasteBusy(false);
      }
    },
    [inputBlocked, addAttachmentPaths, onPasteAttach, onPasteAttachError, releaseBlobPreview],
  );

  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files = dataTransferFiles(e.clipboardData);
      if (files.length === 0 || !onPasteAttach) return;
      e.preventDefault();
      void attachTransferFiles(files);
    },
    [attachTransferFiles, onPasteAttach],
  );

  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!onPasteAttach || inputBlocked) return;
      if (!dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      setDragOver(true);
    },
    [inputBlocked, onPasteAttach],
  );

  const onDragLeave = useCallback(() => setDragOver(false), []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      setDragOver(false);
      if (!onPasteAttach || inputBlocked) return;
      const files = dataTransferFiles(e.dataTransfer);
      if (files.length === 0) return;
      e.preventDefault();
      void attachTransferFiles(files);
    },
    [attachTransferFiles, inputBlocked, onPasteAttach],
  );

  const toggle = useCallback((list: string[], name: string, enabled: boolean) => {
    if (enabled) return list.includes(name) ? list : [...list, name];
    return list.filter((item) => item !== name);
  }, []);

  const toggleSkill = useCallback(
    (name: string, enabled: boolean) => {
      onPick({ ...pick, skills: toggle(pick.skills, name, enabled) });
      ref.current?.focus();
    },
    [pick, onPick, toggle],
  );

  const toggleConnector = useCallback(
    (name: string, enabled: boolean) => onPick({ ...pick, connectors: toggle(pick.connectors, name, enabled) }),
    [pick, onPick, toggle],
  );

  const toggleExpert = useCallback(
    (id: string, enabled: boolean) => {
      onPick({ ...pick, expertIds: toggle(pick.expertIds, id, enabled) });
      ref.current?.focus();
    },
    [pick, onPick, toggle],
  );

  const enabledExperts: ComposerCountExpert[] = experts
    .filter((e) => pick.expertIds.includes(e.id))
    .map((e) => ({ id: e.id, name: e.name }));

  const toolCatalogs = useMemo(
    () => ({
      skill: skills.map((item) => ({ id: item.name, label: item.name, hint: item.description })),
      mcp: connectors.map((item) => ({
        id: item.name,
        label: item.name,
        hint: item.description,
        status: item.status,
      })),
      expert: experts.map((item) => ({ id: item.id, label: item.name, hint: item.description })),
    }),
    [skills, connectors, experts],
  );

  const onToggleTool = useCallback(
    (kind: ComposerToolKind, id: string, next: boolean) => {
      if (kind === "skill") toggleSkill(id, next);
      else if (kind === "mcp") toggleConnector(id, next);
      else toggleExpert(id, next);
    },
    [toggleSkill, toggleConnector, toggleExpert],
  );

  const onManageTool = useCallback(
    (kind: ComposerToolKind) => {
      if (kind === "skill") (onManageSkills ?? onUploadSkill)?.();
      else if (kind === "mcp") onManageConnectors?.();
      else (onManageExperts ?? onUploadExpert)?.();
    },
    [onManageSkills, onUploadSkill, onManageConnectors, onManageExperts, onUploadExpert],
  );

  const openAddMenu = (panel: ComposerAddPanel = "root") => {
    setAddPanel(panel);
    setAddOpen(true);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && mentionPaths.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => Math.min(mentionPaths.length - 1, i + 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        const path = mentionPaths[mentionIndex];
        if (path) applyMentionPick(path);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        const after = value.slice(mention!.end);
        const next = `${value.slice(0, mention!.start)}${after}`;
        onPrompt(next);
        pendingCursor.current = mention!.start;
        setCursor(mention!.start);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const path = mentionPaths[mentionIndex];
        if (path) applyMentionPick(path);
        return;
      }
    }
    // Enter 只换行：保存由表单按钮触发，避免误建任务。Ctrl/Cmd+Enter 有意不绑保存。
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && skills.length > 0) {
      const el = e.currentTarget;
      const before = el.value.slice(0, el.selectionStart);
      if (before === "" || /\s$/.test(before)) {
        e.preventDefault();
        openAddMenu("skills");
      }
    }
  };

  const modelOptions = useMemo(
    () =>
      models.map((m) => {
        if (m.id === DAEMON_DEFAULT_MODEL_ID) {
          return {
            id: m.id,
            label: t("composer.model.daemonDefault"),
            hint: m.label,
            pickerSource: m.pickerSource,
            vendorId: m.vendorId,
          };
        }
        if (m.id === AUTO_MODEL_ID) {
          return {
            id: m.id,
            label: t("composer.model.auto"),
            hint: t("composer.model.autoHint"),
            pickerSource: m.pickerSource ?? "routing",
            vendorId: m.vendorId ?? "auto",
          };
        }
        return {
          id: m.id,
          label: m.label,
          hint: m.label,
          pickerSource: m.pickerSource,
          vendorId: m.vendorId,
          vendorLabel: m.vendorLabel,
          supportsReasoning: m.supportsReasoning,
          info: m.info,
        };
      }),
    [models, t],
  );

  const modelPickerValue = pick.modelId.trim() || fallbackModelId.trim() || AUTO_MODEL_ID;

  return (
    <div className="composer nd-auto-composer">
      <div
        className={`composer-box${dragOver ? " composer-box-drag" : ""}${mentionOpen ? " composer-box-mention" : ""}`}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <MentionPicker
          open={mentionOpen}
          paths={mentionPaths}
          loading={mentionLoading}
          error={mentionError}
          selectedIndex={mentionIndex}
          onSelectedIndexChange={setMentionIndex}
          onPick={applyMentionPick}
        />
        <ComposerAttachments
          paths={pick.attachmentPaths}
          onRemove={removeAttachment}
          onOpen={(path) => onOpenAttachment?.(path)}
          loadPreview={resolveAttachmentPreview}
        />
        <textarea
          ref={ref}
          rows={1}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onTextChange(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onKeyUp={syncCursor}
          onClick={syncCursor}
          onSelect={syncCursor}
          onPaste={onPaste}
          disabled={!canEdit}
          spellCheck={false}
        />
        <div className="composer-toolbar">
          <div className="toolbar-controls">
            <div className="composer-add-wrap">
              <button
                type="button"
                className={`composer-add-btn${addOpen ? " open" : ""}`}
                title={t("composer.add.open")}
                disabled={!canEdit}
                aria-expanded={addOpen}
                onClick={() => (addOpen ? setAddOpen(false) : openAddMenu("root"))}
              >
                <Icon name="plus" size={16} />
              </button>
              <ComposerAddMenu
                open={addOpen}
                panel={addPanel}
                disabled={!canEdit}
                mode={pick.mode}
                skills={skills}
                connectors={connectors}
                experts={experts}
                marketExperts={marketExperts}
                selectedSkills={pick.skills}
                selectedConnectors={pick.connectors}
                selectedExperts={pick.expertIds}
                onOpenChange={setAddOpen}
                onPanelChange={setAddPanel}
                onModeChange={(m: UiMode) => onPick({ ...pick, mode: m })}
                onPickFile={onPickFile}
                onToggleSkill={toggleSkill}
                onToggleConnector={toggleConnector}
                onToggleExpert={toggleExpert}
                onInstallExpert={onInstallExpert}
                onOpenSkillDetail={onOpenSkillDetail}
                onOpenConnectorDetail={onOpenConnectorDetail}
                onOpenExpertDetail={onOpenExpertDetail}
                onManageSkills={onManageSkills}
                onUploadSkill={onUploadSkill}
                onManageConnectors={onManageConnectors}
                onUploadExpert={onUploadExpert}
                onManageExperts={onManageExperts}
              />
            </div>
            <ComposerToolCounts
              skills={pick.skills}
              connectors={pick.connectors}
              experts={enabledExperts}
              disabled={!canEdit}
              onRemoveSkill={(name) => onPick({ ...pick, skills: pick.skills.filter((item) => item !== name) })}
              onRemoveConnector={(name) => onPick({ ...pick, connectors: pick.connectors.filter((item) => item !== name) })}
              onRemoveExpert={canEdit ? (id) => toggleExpert(id, false) : undefined}
              catalogs={toolCatalogs}
              onToggle={onToggleTool}
              onManage={onManageTool}
            />
            {!hidden.memory ? (
              <ComposerMemoryToggle
                value={pick.memoryPolicy}
                disabled={!canEdit}
                onChange={onMemoryPolicyChange}
                onOpenSettings={onOpenMemorySettings}
              />
            ) : null}
            {!hidden.sandbox ? (
              <ComposerSandboxToggles
                value={pick.sandboxScope}
                mode={pick.mode}
                disabled={!canEdit}
                onChange={(sandboxScope: UiSandboxScope) => onPick({ ...pick, sandboxScope })}
              />
            ) : null}
            {!hidden.mode ? (
              <ComposerModePicker mode={pick.mode} disabled={!canEdit} onChange={(m: UiMode) => onPick({ ...pick, mode: m })} />
            ) : null}
          </div>
          <div className="composer-toolbar-send">
            {modelOptions.length > 0 ? (
              <ComposerPicker
                variant="model"
                value={modelPickerValue}
                options={modelOptions}
                onChange={(modelId: string) => onPick({ ...pick, modelId })}
                disabled={!canEdit}
                ariaLabel={t("composer.model.aria")}
                efforts={efforts}
                onEffortChange={onEffortChange}
                globalEffort={globalEffort}
                onGlobalEffortChange={onGlobalEffortChange}
                contexts={contexts}
                onContextChange={onContextChange}
                onManageModels={onOpenSettings}
                adaptiveLabel
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
