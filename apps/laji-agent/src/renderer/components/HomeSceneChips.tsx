import { useCallback, useEffect, useState } from "react";

import type { UiMode, UiToolSurface } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

export type HomeScene = "docs" | "code" | "plan";

export const HOME_SCENES: Array<{
  id: HomeScene;
  labelKey: MessageKey;
  mode: UiMode;
  toolSurface: UiToolSurface;
}> = [
  { id: "docs", labelKey: "home.scene.docs", mode: "auto", toolSurface: "chat" },
  { id: "code", labelKey: "home.scene.code", mode: "auto", toolSurface: "code" },
  { id: "plan", labelKey: "home.scene.plan", mode: "plan", toolSurface: "auto" },
];

export function sceneFromComposerState(
  mode: UiMode,
  toolSurface: UiToolSurface,
): HomeScene {
  if (mode === "plan") return "plan";
  if (toolSurface === "chat" || mode === "readonly") return "docs";
  // `auto` 工具面在运行时就是 code 面（带仓库工具），工作区不再是「文档问答」的代理。
  return "code";
}

interface Props {
  mode: UiMode;
  toolSurface: UiToolSurface;
  onModeChange(mode: UiMode): void;
  onToolSurfaceChange(surface: UiToolSurface): void;
  /** Tighter spacing when stacked above the conversation composer. */
  variant?: "home" | "composer";
}

export function HomeSceneChips({
  mode,
  toolSurface,
  onModeChange,
  onToolSurfaceChange,
  variant = "home",
}: Props) {
  const t = useT();
  const [scene, setScene] = useState<HomeScene>(() =>
    sceneFromComposerState(mode, toolSurface),
  );

  useEffect(() => {
    setScene(sceneFromComposerState(mode, toolSurface));
  }, [mode, toolSurface]);

  const applyScene = useCallback(
    (id: HomeScene) => {
      setScene(id);
      const s = HOME_SCENES.find((x) => x.id === id);
      if (!s) return;
      onModeChange(s.mode);
      onToolSurfaceChange(s.toolSurface);
    },
    [onModeChange, onToolSurfaceChange],
  );

  return (
    <div className={`nd-scene-row${variant === "composer" ? " nd-scene-row-composer" : ""}`}>
      {HOME_SCENES.map((s) => (
        <button
          key={s.id}
          type="button"
          className={`nd-scene-chip ${scene === s.id ? "active" : ""}`}
          onClick={() => applyScene(s.id)}
        >
          {t(s.labelKey)}
        </button>
      ))}
    </div>
  );
}
