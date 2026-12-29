import type { WorkspaceState } from "../../shared/desktop-messages";
import type { ActivityView, BottomPanelTab } from "@laji/workbench/WorkbenchShell";
import type { OpenDoc } from "@laji/workbench/types";

import { openDocsAfterWorkspaceSwitch } from "./workspace-switch";

export interface EditorState {
  workspace: WorkspaceState | null;
  sidebarView: ActivityView;
  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  rightPanelOpen: boolean;
  leftPanelOpen: boolean;
  docs: OpenDoc[];
  activeDocId: string | null;
  toast: { level: "error"; message: string } | null;
}

export const initialEditorState: EditorState = {
  workspace: null,
  sidebarView: "explorer",
  bottomPanelOpen: true,
  bottomPanelTab: "terminal",
  rightPanelOpen: false,
  leftPanelOpen: true,
  docs: [],
  activeDocId: null,
  toast: null,
};

export type EditorAction =
  | { type: "workspace"; state: WorkspaceState }
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  | { type: "activateDoc"; id: string }
  | { type: "closeDoc"; id: string }
  | { type: "setSidebarView"; view: ActivityView }
  | { type: "setBottomPanelTab"; tab: BottomPanelTab }
  | { type: "toggleBottomPanel"; open?: boolean }
  | { type: "toggleRightPanel"; open?: boolean }
  | { type: "toggleLeftPanel"; open?: boolean }
  | { type: "toast"; level: "error"; message: string };

/** Open docs hold workspace-relative paths; a workspace switch must not keep showing
 *  the previous root's files (reads for them fail with ENOENT under the new root). */
function withWorkspaceState(state: EditorState, next: WorkspaceState): EditorState {
  const { docs, activeDocId } = openDocsAfterWorkspaceSwitch(
    state.workspace?.current?.path,
    next.current?.path,
    state.docs,
    state.activeDocId,
  );
  return { ...state, workspace: next, docs, activeDocId };
}

let docSeq = 0;

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case "workspace":
      return withWorkspaceState(state, action.state);
    case "openFile": {
      const existing = state.docs.find((d) => d.kind === "file" && d.path === action.path);
      if (existing) {
        return {
          ...state,
          activeDocId: existing.id,
          docs: state.docs.map((d) =>
            d.kind === "file" && d.id === existing.id ? { ...d, line: action.line, endLine: action.endLine, revealSeq: (d.revealSeq ?? 0) + 1 } : d,
          ),
        };
      }
      docSeq += 1;
      const doc: OpenDoc = { id: `doc-${docSeq}`, kind: "file", path: action.path, line: action.line, endLine: action.endLine };
      return { ...state, docs: [...state.docs, doc], activeDocId: doc.id };
    }
    case "activateDoc":
      return { ...state, activeDocId: action.id };
    case "closeDoc": {
      const docs = state.docs.filter((d) => d.id !== action.id);
      const activeDocId = state.activeDocId === action.id ? (docs.at(-1)?.id ?? null) : state.activeDocId;
      return { ...state, docs, activeDocId };
    }
    case "setSidebarView":
      return { ...state, sidebarView: action.view };
    case "setBottomPanelTab":
      return { ...state, bottomPanelTab: action.tab, bottomPanelOpen: true };
    case "toggleBottomPanel":
      return { ...state, bottomPanelOpen: action.open ?? !state.bottomPanelOpen };
    case "toggleRightPanel":
      return { ...state, rightPanelOpen: action.open ?? !state.rightPanelOpen };
    case "toggleLeftPanel":
      return { ...state, leftPanelOpen: action.open ?? !state.leftPanelOpen };
    case "toast":
      return { ...state, toast: { level: action.level, message: action.message } };
  }
}
