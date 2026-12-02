// New-session scene row: 文档问答 / 代码开发 / Plan 规划.
//
// The Agent home offers these three; the editor panel (VS Code webview) has no workspace picker —
// the folder comes from the open workspace — so the row is the whole new-session surface here.
// Presets mirror `apps/laji-agent`'s `HomeSceneChips` so both hosts mean the same thing by a scene.

import type { UiMode, UiToolSurface } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

export type SessionScene = "docs" | "code" | "plan";

export const SESSION_SCENES: ReadonlyArray<{
  id: SessionScene;
  labelKey: MessageKey;
  hintKey: MessageKey;
  mode: UiMode;
  toolSurface: UiToolSurface;
}> = [
  { id: "docs", labelKey: "home.scene.docs", hintKey: "home.scene.docs.subtitle", mode: "auto", toolSurface: "chat" },
  { id: "code", labelKey: "home.scene.code", hintKey: "home.scene.code.subtitle", mode: "auto", toolSurface: "code" },
  { id: "plan", labelKey: "home.scene.plan", hintKey: "home.scene.plan.subtitle", mode: "plan", toolSurface: "auto" },
];

/** Which scene the composer's current mode / tool surface corresponds to. */
export function sceneFromComposerState(mode: UiMode, toolSurface: UiToolSurface): SessionScene {
  if (mode === "plan") return "plan";
  if (toolSurface === "chat" || mode === "readonly") return "docs";
  return "code";
}

interface Props {
  mode: UiMode;
  toolSurface: UiToolSurface;
  onModeChange(mode: UiMode): void;
  onToolSurfaceChange(surface: UiToolSurface): void;
}

export function SceneChips({ mode, toolSurface, onModeChange, onToolSurfaceChange }: Props) {
  const t = useT();
  const active = sceneFromComposerState(mode, toolSurface);

  return (
    <div className="scene-chips" role="radiogroup" aria-label={t("home.scene.aria")}>
      {SESSION_SCENES.map((scene) => (
        <button
          key={scene.id}
          type="button"
          role="radio"
          aria-checked={active === scene.id}
          className={`scene-chip ${active === scene.id ? "active" : ""}`}
          title={t(scene.hintKey)}
          onClick={() => {
            onModeChange(scene.mode);
            onToolSurfaceChange(scene.toolSurface);
          }}
        >
          {t(scene.labelKey)}
        </button>
      ))}
    </div>
  );
}
