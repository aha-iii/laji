// Empty state — WorkBuddy-style: scene chips, quick tags, large composer, workspace bar.

import { useCallback, useRef, useState } from "react";

import { Composer, type ComposerConnectorOption, type ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, ModelOption, UiMode } from "@laji/client-core/shared/model";
import type { PickedFile } from "@nerve-ext/webview/state";

import type { RecentWorkspace } from "../../shared/state";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

type HomeScene = "code" | "docs" | "plan";

interface Props {
  workspace: RecentWorkspace | null;
  mode: UiMode;
  modelId: string;
  models: ModelOption[];
  editor: EditorContext;
  parentRunId: string | null;
  disabled: boolean;
  connected: boolean;
  picking: boolean;
  pickedFile: PickedFile | null;
  onSend(text: string, mode: UiMode, modelId: string, options: SendOptions): void;
  onModeChange(mode: UiMode): void;
  onSandboxScopeChange(scope: import("@laji/client-core/shared/run-policy").UiSandboxScope): void;
  sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope;
  toolSurface: import("@laji/client-core/shared/model").UiToolSurface;
  onModelChange(modelId: string): void;
  onPickFile(): void;
  onPasteAttach?: (files: File[]) => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
  onOpenAttachment?: (path: string) => void;
  loadAttachmentPreview?: (path: string) => Promise<string | null>;
  onNewSession(): void;
  onOpenSettings(target?: "model"): void;
  onPickWorkspace(): void;
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  toolDefaultsKey?: string | null;
  defaultSkills?: string[];
  defaultConnectors?: string[];
  onToolDefaultsChange?(patch: { defaultSkills?: string[]; defaultConnectors?: string[] }): void;
  variant?: "main" | "panel";
}

const SCENES: Array<{ id: HomeScene; labelKey: MessageKey; mode: UiMode }> = [
  { id: "code", labelKey: "home.scene.code", mode: "ask" },
  { id: "docs", labelKey: "home.scene.docs", mode: "readonly" },
  { id: "plan", labelKey: "home.scene.plan", mode: "plan" },
];

const QUICK: Array<{ id: string; labelKey: MessageKey; templateKey: MessageKey }> = [
  { id: "fix", labelKey: "home.quick.fix", templateKey: "home.quick.fix.template" },
  { id: "test", labelKey: "home.quick.test", templateKey: "home.quick.test.template" },
  { id: "review", labelKey: "home.quick.review", templateKey: "home.quick.review.template" },
  { id: "refactor", labelKey: "home.quick.refactor", templateKey: "home.quick.refactor.template" },
  { id: "explain", labelKey: "home.quick.explain", templateKey: "home.quick.explain.template" },
];

export function HomeView(props: Props) {
  const t = useT();
  const [scene, setScene] = useState<HomeScene>("code");
  const [seed, setSeed] = useState<{ id: number; text: string } | null>(null);
  const seedSeq = useRef(0);

  const applyScene = useCallback(
    (id: HomeScene) => {
      setScene(id);
      const s = SCENES.find((x) => x.id === id);
      if (s) props.onModeChange(s.mode);
    },
    [props],
  );

  const applyQuick = (templateKey: MessageKey) => {
    seedSeq.current += 1;
    setSeed({ id: seedSeq.current, text: t(templateKey) });
  };

  const send = (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
    props.onSend(text, mode, modelId, options);
  };

  return (
    <div className="nd-home">
      <div className="nd-home-inner">
        <h1>{t("home.title")}</h1>

        <div className="nd-scene-row">
          {SCENES.map((s) => (
            <button key={s.id} type="button" className={`nd-scene-chip ${scene === s.id ? "active" : ""}`} onClick={() => applyScene(s.id)}>
              {t(s.labelKey)}
            </button>
          ))}
        </div>

        <div className="nd-quick-row">
          {QUICK.map((q) => (
            <button key={q.id} type="button" className="nd-quick-tag" onClick={() => applyQuick(q.templateKey)}>
              {t(q.labelKey)}
            </button>
          ))}
        </div>

        {!props.workspace && (
          <div className="nd-home-warn">
            <Icon name="warning" />
            <span>{t("home.noWorkspace")}</span>
          </div>
        )}

        <div className="nd-home-composer-wrap">
          <Composer
            mode={props.mode}
            sandboxScope={props.sandboxScope}
            toolSurface={props.toolSurface}
            modelId={props.modelId}
            models={props.models}
            editor={props.editor}
            parentRunId={props.parentRunId}
            disabled={props.disabled || props.workspace === null}
            connected={props.connected}
            picking={props.picking}
            pickedFile={props.pickedFile}
            promptSeed={seed}
            onSend={send}
            onModeChange={props.onModeChange}
            onSandboxScopeChange={props.onSandboxScopeChange}
            onModelChange={props.onModelChange}
            onPickFile={props.onPickFile}
            onPasteAttach={props.onPasteAttach}
            onPasteAttachError={props.onPasteAttachError}
            onOpenAttachment={props.onOpenAttachment}
            loadAttachmentPreview={props.loadAttachmentPreview}
            onNewSession={props.onNewSession}
            onOpenSettings={props.onOpenSettings}
            skills={props.skills}
            connectors={props.connectors}
            onManageSkills={props.onManageSkills}
            onUploadSkill={props.onUploadSkill}
            onManageConnectors={props.onManageConnectors}
            toolDefaultsKey={props.toolDefaultsKey}
            defaultSkills={props.defaultSkills}
            defaultConnectors={props.defaultConnectors}
            onToolDefaultsChange={props.onToolDefaultsChange}
          />
          <div className="nd-home-composer-foot">
            <button type="button" className="nd-workspace-foot" onClick={props.onPickWorkspace} disabled={props.workspace === null}>
              <Icon name="file" size={12} />
              {props.workspace ? props.workspace.name : t("home.selectWorkspace")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
