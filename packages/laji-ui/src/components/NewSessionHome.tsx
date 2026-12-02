// New-session page for the editor panel: title + 文档问答 / 代码开发 / Plan chips + composer,
// centred like the Agent home (`apps/laji-agent` `HomeView`). The only thing missing here is the
// workspace picker — the panel's workspace is whichever folder this window has open.

import type { ReactNode } from "react";

import type { UiMode, UiToolSurface } from "@laji/client-core/shared/model";

import { useT } from "../i18n";

import { SceneChips } from "./SceneChips";

interface Props {
  mode: UiMode;
  toolSurface: UiToolSurface;
  onModeChange(mode: UiMode): void;
  onToolSurfaceChange(surface: UiToolSurface): void;
  /** The composer, pinned under the chips. */
  children: ReactNode;
}

export function NewSessionHome({ mode, toolSurface, onModeChange, onToolSurfaceChange, children }: Props) {
  const t = useT();

  return (
    <div className="nd-home">
      <div className="nd-home-inner">
        <h1>{t("home.title")}</h1>
        <SceneChips
          mode={mode}
          toolSurface={toolSurface}
          onModeChange={onModeChange}
          onToolSurfaceChange={onToolSurfaceChange}
        />
        <div className="nd-home-composer-wrap">{children}</div>
      </div>
    </div>
  );
}
