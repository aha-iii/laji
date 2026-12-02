// Agent right panel: VS Code-style terminal (reuse Workbench TerminalPanel + shared host).

import { useContext, useMemo } from "react";

import { TerminalPanel } from "@laji/workbench/components/TerminalPanel";
import { WorkbenchHostProvider } from "@laji/workbench/host";

import { I18nContext } from "../i18n";
import { createAgentWorkbenchHost } from "../workbench-host";

interface Props {
  theme: "light" | "dark";
  workspaceKey: string;
  /** Right panel terminal tab is selected (layout visible). */
  panelVisible?: boolean;
}

export function PanelTerminalPanel({ theme, workspaceKey, panelVisible = true }: Props) {
  const i18n = useContext(I18nContext);
  const host = useMemo(() => createAgentWorkbenchHost(i18n), [i18n]);

  return (
    <WorkbenchHostProvider host={host}>
      <TerminalPanel theme={theme} workspaceKey={workspaceKey} panelVisible={panelVisible} />
    </WorkbenchHostProvider>
  );
}
