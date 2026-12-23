// Empty state — WorkBuddy-style: scene chips, large composer, workspace bar.

import { Composer, type ComposerConnectorOption, type ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { Icon } from "@nerve-ext/webview/components/Icon";
import { workspaceDraftScope } from "@nerve-ext/webview/composer-drafts";
import type { SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, ModelOption, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import type { PickedFile } from "@nerve-ext/webview/state";

import type { RecentWorkspace } from "../../shared/state";
import { useT } from "../i18n";
import { spaceLabel } from "../workspace-label";

import { HomeSceneChips } from "./HomeSceneChips";
import { SpaceFolderIcon } from "./SpaceFolderIcon";
import { TtyMotdRows, TtyPrompt } from "./terminal/TtyMotd";
import { TtyPickbar } from "./terminal/TtyPickbar";

interface Props {
  workspace: RecentWorkspace | null;
  mode: UiMode;
  sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope;
  toolSurface: UiToolSurface;
  modelId: string;
  models: ModelOption[];
  editor: EditorContext;
  parentRunId: string | null;
  disabled: boolean;
  connected: boolean;
  connectionStatus?: "connected" | "connecting" | "starting" | "disconnected" | null;
  picking: boolean;
  pickedFile: PickedFile | null;
  /** 外部来的一键预填（能除 deep link）：id 变化才生效，只填空不进发送。 */
  prefill?: { id: number; text: string } | null;
  onSend(text: string, mode: UiMode, modelId: string, options: SendOptions): void;
  onModeChange(mode: UiMode): void;
  onSandboxScopeChange(scope: import("@laji/client-core/shared/run-policy").UiSandboxScope): void;
  /** Composer 记忆档位（可选；未接线则不显示记忆控件）。 */
  memoryPolicy?: import("@laji/client-core/shared/run-policy").UiMemoryPolicy;
  onMemoryPolicyChange?(policy: import("@laji/client-core/shared/run-policy").UiMemoryPolicy): void;
  onToolSurfaceChange(surface: UiToolSurface): void;
  onModelChange(modelId: string): void;
  /** Per-model thinking effort / context window（透传给 Composer 的模型选择器详情卡）。 */
  modelEfforts?: Record<string, number>;
  onModelEffortChange?(modelId: string, budget: number): void;
  modelContexts?: Record<string, number>;
  onModelContextChange?(modelId: string, tokens: number): void;
  globalEffort?: number;
  onGlobalEffortChange?(budget: number): void;
  onPickFile(): void;
  onPasteAttach?: (files: File[], origin?: "paste" | "drop") => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
  onOpenAttachment?: (path: string, line?: number, endLine?: number) => void;
  loadAttachmentPreview?: (path: string) => Promise<string | null>;
  onNewSession(): void;
  onOpenSettings(target?: "model"): void;
  /** Memory popover "manage in settings" → memory section of settings. */
  onOpenMemorySettings?: () => void;
  onPickWorkspace(): void;
  composerEnterWithCtrl?: boolean;
  composerBusyPolicy?: "queue" | "parallel";
  /** 并行任务排队归属；`client-queue` = 排队期不落 run。 */
  parallelQueueMode?: "client-queue" | "daemon-held";
  composerQueuedSendPolicy?: "interrupt" | "wait";
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  experts?: import("@laji/client-core/shared/model").ComposerExpertOption[];
  marketExperts?: { id: string; name: string; description: string }[];
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onInstallExpert?(id: string): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  toolDefaultsKey?: string | null;
  defaultSkills?: string[];
  defaultConnectors?: string[];
  defaultExperts?: string[];
  onToolDefaultsChange?(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  /** Editor right panel — composer pinned to bottom, compact chips (VS Code Chat layout). */
  variant?: "default" | "panel";
  /** 当前是否 terminal 皮肤。由调用方从 settings 传入；render 期间读 DOM dataset 会
   *  拿到切换前的旧值（layout effect 在 render 之后才跑），导致 MOTD/Composer 慢一拍。 */
  ttySkin?: boolean;
}

export function HomeView(props: Props) {
  const t = useT();
  const panel = props.variant === "panel";
  const showHomeChips = !panel;
  // terminal 皮肤：标题+chips 换成 MOTD 开屏（照片 + vim 波浪列 + 纯终端 prompt 输入行），
  // 完整 Composer 只在非终端皮肤渲染。
  const tty = !panel && (props.ttySkin ?? document.documentElement.dataset.workbenchSkin === "terminal");

  const send = (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
    props.onSend(text, mode, modelId, options);
  };

  const motdModelLabel = props.models.find((o) => o.id === props.modelId)?.label ?? props.modelId;
  const skillAll = props.skills ?? [];
  const skillOn = skillAll.filter((x) => (props.defaultSkills ?? []).includes(x.name));
  const mcpAll = props.connectors ?? [];
  const mcpOn = mcpAll.filter((x) => (props.defaultConnectors ?? []).includes(x.name));
  const expertId = props.defaultExperts?.[0] ?? "";
  const expertName = expertId ? (props.experts?.find((x) => x.id === expertId)?.name ?? expertId) : "";

  return (
    <div className={`nd-home ${panel ? "nd-home-panel" : ""}`}>
      <div className="nd-home-inner">
        {tty ? (
          <div className="tty-motd tty-motd--home">
            <div className="tty-motd__photo">
              <img src="/laji-cat.jpg" alt="" draggable={false} />
            </div>
            <TtyMotdRows
              modelLabel={motdModelLabel}
              mode={props.mode}
              expertName={expertName}
              skillOn={skillOn.length}
              skillAll={skillAll.length}
              mcpOn={mcpOn.length}
              mcpAll={mcpAll.length}
              prompt={
                <TtyPrompt
                  disabled={props.disabled || props.workspace === null}
                  onSend={(text) => props.onSend(text, props.mode, props.modelId, { attachActiveFile: false, attachSelection: false })}
                  models={props.models}
                  modelId={props.modelId}
                  mode={props.mode}
                  experts={props.experts}
                  currentExpertId={expertId}
                  skills={skillAll}
                  connectors={mcpAll}
                  defaultSkills={props.defaultSkills}
                  defaultConnectors={props.defaultConnectors}
                  sandboxScope={props.sandboxScope}
                  onPickExpert={(id) =>
                    props.onToolDefaultsChange?.({ defaultExperts: id ? [id] : [] })
                  }
                  onSandboxScopeChange={props.onSandboxScopeChange}
                  onModelChange={props.onModelChange}
                  onModeChange={props.onModeChange}
                  onToolDefaultsChange={props.onToolDefaultsChange}
                />
              }
            />
          </div>
        ) : (
          <>
            {!panel && <h1>{t("home.title")}</h1>}
            {showHomeChips ? (
              <HomeSceneChips
                mode={props.mode}
                toolSurface={props.toolSurface}
                onModeChange={props.onModeChange}
                onToolSurfaceChange={props.onToolSurfaceChange}
              />
            ) : null}
          </>
        )}
        {/* 选择器条（terminal 皮肤）：model/mode/expert/mcp/skill/sandbox，命令+点选双通道 */}
        {tty ? (
          <TtyPickbar
            modelId={props.modelId}
            modelLabel={motdModelLabel}
            models={props.models}
            modelContexts={props.modelContexts}
            mode={props.mode}
            experts={props.experts}
            currentExpertId={expertId}
            skills={skillAll}
            connectors={mcpAll}
            defaultSkills={props.defaultSkills}
            defaultConnectors={props.defaultConnectors}
            defaultExperts={props.defaultExperts}
            sandboxScope={props.sandboxScope}
            memoryPolicy={props.memoryPolicy}
            onModelChange={props.onModelChange}
            onModeChange={props.onModeChange}
            onSandboxScopeChange={props.onSandboxScopeChange}
            onMemoryPolicyChange={props.onMemoryPolicyChange}
            onToolDefaultsChange={props.onToolDefaultsChange}
          />
        ) : null}

        {!props.workspace && (
          <div className="nd-home-warn">
            <Icon name="warning" />
            <span>{t("home.noWorkspace")}</span>
          </div>
        )}

        <div className="nd-home-composer-wrap">
          {!tty && (
            <Composer
            mode={props.mode}
            sandboxScope={props.sandboxScope}
            toolSurface={props.toolSurface}
            modelId={props.modelId}
            models={props.models}
            editor={props.editor}
            parentRunId={props.parentRunId}
            draftScope={props.workspace ? workspaceDraftScope(props.workspace.path) : null}
            workspaceRoot={props.workspace?.path}
            disabled={props.disabled || props.workspace === null}
            connected={props.connected}
            connectionStatus={props.connectionStatus}
            picking={props.picking}
            pickedFile={props.pickedFile}
            prefill={props.prefill ?? null}
            onSend={send}
            onModeChange={props.onModeChange}
            onSandboxScopeChange={props.onSandboxScopeChange}
            memoryPolicy={props.memoryPolicy}
            onMemoryPolicyChange={props.onMemoryPolicyChange}
            onToolSurfaceChange={props.onToolSurfaceChange}
            onModelChange={props.onModelChange}
            modelEfforts={props.modelEfforts}
            onModelEffortChange={props.onModelEffortChange}
            modelContexts={props.modelContexts}
            onModelContextChange={props.onModelContextChange}
            globalEffort={props.globalEffort}
            onGlobalEffortChange={props.onGlobalEffortChange}
            onPickFile={props.onPickFile}
            onPasteAttach={props.onPasteAttach}
            onPasteAttachError={props.onPasteAttachError}
            onOpenAttachment={props.onOpenAttachment}
            loadAttachmentPreview={props.loadAttachmentPreview}
            onNewSession={props.onNewSession}
            onOpenSettings={props.onOpenSettings}
            onOpenMemorySettings={props.onOpenMemorySettings}
            toolDefaultsKey={props.toolDefaultsKey}
            defaultSkills={props.defaultSkills}
            defaultConnectors={props.defaultConnectors}
            defaultExperts={props.defaultExperts}
            onToolDefaultsChange={props.onToolDefaultsChange}
            skills={props.skills}
            connectors={props.connectors}
            experts={props.experts}
            marketExperts={props.marketExperts}
            onManageSkills={props.onManageSkills}
            onUploadSkill={props.onUploadSkill}
            onManageConnectors={props.onManageConnectors}
            onInstallExpert={props.onInstallExpert}
            onUploadExpert={props.onUploadExpert}
            onManageExperts={props.onManageExperts}
            onOpenSkillDetail={props.onOpenSkillDetail}
            onOpenConnectorDetail={props.onOpenConnectorDetail}
            onOpenExpertDetail={props.onOpenExpertDetail}
            composerEnterWithCtrl={props.composerEnterWithCtrl}
            composerBusyPolicy={props.composerBusyPolicy}
            parallelQueueMode={props.parallelQueueMode}
            composerQueuedSendPolicy={props.composerQueuedSendPolicy}
          />
          )}
          {!panel && (
            <div className="nd-home-composer-foot">
              <button type="button" className="nd-workspace-foot" onClick={props.onPickWorkspace} disabled={props.workspace === null}>
                <SpaceFolderIcon open size={13} />
                {props.workspace ? spaceLabel(t, props.workspace) : t("home.selectWorkspace")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
