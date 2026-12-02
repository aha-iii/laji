// Right-hand panel: tabs for the Monaco file/diff viewer, the terminal and the
// workspace explorer, plus a drag handle for the width.

import { useCallback, useEffect, useRef } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { EditorContext } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import type { OpenDoc, PanelTab } from "../state/desktop";
import { FilesTab } from "./FilesTab";
import { TerminalTab } from "./TerminalTab";
import { TreeTab } from "./TreeTab";

const MIN_WIDTH_PX = 300;
const MAX_WIDTH_RATIO = 0.7;

interface Props {
  tab: PanelTab;
  docs: OpenDoc[];
  activeDocId: string | null;
  theme: "light" | "dark";
  workspaceKey: string;
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onTab(tab: PanelTab): void;
  onClose(): void;
  onActivateDoc(id: string): void;
  onCloseDoc(id: string): void;
  onOpenFile(path: string): void;
  onAttach(path: string): void;
  onError(message: string): void;
}

const TABS: Array<{ id: PanelTab; labelKey: "panel.files" | "panel.terminal" | "panel.tree" }> = [
  { id: "files", labelKey: "panel.files" },
  { id: "terminal", labelKey: "panel.terminal" },
  { id: "tree", labelKey: "panel.tree" },
];

export function PanelView(props: Props) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    dragging.current = true;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragging.current || !ref.current) return;
      const width = Math.min(window.innerWidth * MAX_WIDTH_RATIO, Math.max(MIN_WIDTH_PX, window.innerWidth - e.clientX));
      ref.current.style.width = `${Math.round(width)}px`;
    };
    const onUp = () => {
      dragging.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  const activeDoc = props.docs.find((d) => d.id === props.activeDocId) ?? null;
  const activePath = activeDoc && activeDoc.kind === "file" ? activeDoc.path : null;

  useEffect(() => {
    if (props.tab !== "files" || activePath === null) {
      props.onEditorContext(EMPTY_EDITOR_CONTEXT);
    }
  }, [props.tab, activePath, props.onEditorContext]);

  return (
    <div className="nd-panel" ref={ref}>
      <div className="nd-panel-resizer" onPointerDown={onPointerDown} role="separator" aria-orientation="vertical" />
      <div className="nd-panel-tabs">
        {TABS.map((tab) => (
          <button key={tab.id} className={`nd-tab ${props.tab === tab.id ? "active" : ""}`} onClick={() => props.onTab(tab.id)}>
            {t(tab.labelKey)}
          </button>
        ))}
        <span className="spacer" />
        <button className="icon-btn" title={t("panel.close")} onClick={props.onClose}>
          <Icon name="x" size={12} />
        </button>
      </div>
      {props.tab === "files" && (
        <FilesTab
          docs={props.docs}
          activeDocId={props.activeDocId}
          workspacePath={props.workspaceKey}
          theme={props.theme}
          tabCompletion={props.tabCompletion}
          onEditorContext={props.onEditorContext}
          onActivate={props.onActivateDoc}
          onClose={props.onCloseDoc}
          onError={props.onError}
        />
      )}
      {props.tab === "terminal" && <TerminalTab theme={props.theme} workspaceKey={props.workspaceKey} />}
      {props.tab === "tree" && (
        <TreeTab workspaceKey={props.workspaceKey} activePath={activePath} onOpenFile={props.onOpenFile} onAttach={props.onAttach} onError={props.onError} />
      )}
    </div>
  );
}
