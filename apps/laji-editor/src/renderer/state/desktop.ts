// Desktop shell state. The chat part is the upstream webview reducer
// (`@nerve-ext/webview/state`) driven by the same host messages; the rest is
// desktop-only: route, workspace list, task list, panel, open documents.
//
// Session UI: one frame from the host — init/snapshot always bundle
// `conversation` + `sessionView`; the renderer applies both together.

import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { AppState as ChatState, AppAction as ChatAction } from "@nerve-ext/webview/state";
import { appReducer as chatReducer, initialState as chatInitial } from "@nerve-ext/webview/state";

import type { DesktopEvent, UpdaterStatus, WorkspaceState } from "../../shared/desktop-messages";
import type { RunListEntry } from "../../shared/run-list";
import { SIDEBAR_DRAFT_RUN_ID_PREFIX } from "../../shared/run-list";
import type { DesktopSettings } from "../../shared/settings";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import {
  EMPTY_SESSION_VIEW,
  sessionViewMatchesConversation,
  type SessionView,
} from "../../shared/session-view";
import type { SettingsSection } from "../components/SettingsShell";

export type Route = "main" | "settings" | "connectors" | "usage" | "skills" | "workshop";
export type PanelTab = "files" | "terminal" | "tree";

export type OpenDoc =
  | { id: string; kind: "file"; path: string; line?: number; endLine?: number; revealSeq?: number }
  | { id: string; kind: "diff"; title: string; path: string | null; original: string; modified: string };

export interface Toast {
  id: number;
  level: "info" | "error";
  message: string;
}

export interface DesktopState {
  chat: ChatState;
  /** Bundled with every host init/snapshot — never updated alone. */
  sessionView: SessionView;
  route: Route;
  workspace: WorkspaceState | null;
  runs: RunListEntry[] | null;
  runsError: string | null;
  settings: DesktopSettings;
  systemDark: boolean;
  sidebarOpen: boolean;
  panelOpen: boolean;
  panelTab: PanelTab;
  docs: OpenDoc[];
  activeDocId: string | null;
  paletteOpen: boolean;
  filePickerOpen: boolean;
  toast: Toast | null;
  updater: UpdaterStatus | null;
  pendingAttach: { id: number; path: string } | null;
  settingsSection: SettingsSection | null;
}

export const initialDesktopState: DesktopState = {
  chat: chatInitial,
  sessionView: { ...EMPTY_SESSION_VIEW },
  route: "main",
  workspace: null,
  runs: null,
  runsError: null,
  settings: DEFAULT_SETTINGS,
  systemDark: true,
  sidebarOpen: true,
  panelOpen: false,
  panelTab: "files",
  docs: [],
  activeDocId: null,
  paletteOpen: false,
  filePickerOpen: false,
  toast: null,
  updater: null,
  pendingAttach: null,
  settingsSection: null,
};

export type DesktopAction =
  | { type: "chat"; action: ChatAction }
  | { type: "desktop"; event: DesktopEvent }
  | { type: "route"; route: Route; settingsSection?: SettingsSection }
  | { type: "workspace"; state: WorkspaceState }
  | { type: "runs"; runs: RunListEntry[] }
  | { type: "runsError"; error: string }
  | { type: "settings"; settings: DesktopSettings }
  | { type: "toggleSidebar"; open?: boolean }
  | { type: "togglePanel"; open?: boolean; tab?: PanelTab }
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  | { type: "openDiff"; title: string; path: string | null; original: string; modified: string }
  | { type: "activateDoc"; id: string }
  | { type: "closeDoc"; id: string }
  | { type: "palette"; open: boolean }
  | { type: "filePicker"; open: boolean }
  | { type: "toast"; level: Toast["level"]; message: string }
  | { type: "dismissToast" }
  | { type: "attachPath"; path: string };

let toastSeq = 0;
let attachSeq = 0;
let docSeq = 0;

/**
 * Apply one atomic session frame. The main process decides which session is focused and does
 * not send frames for superseded loads, so there is nothing to reconcile here — the frame is
 * adopted as-is.
 *
 * The one guard left is the pairing assertion: a `ready` view whose conversation lacks the
 * session root would render the home composer under a session title, so it is downgraded to
 * `loading` and logged as the protocol violation it is.
 */
function applySessionFrame(
  state: DesktopState,
  msg: Extract<HostToWebview, { type: "init" | "snapshot" }>,
): DesktopState {
  const chat = chatReducer(state.chat, { type: "host", msg });
  let view = msg.sessionView ?? state.sessionView;
  if (msg.sessionView && !sessionViewMatchesConversation(msg.sessionView, chat.conversation)) {
    console.warn(
      `[nerve:renderer] ${msg.type} sessionView phase=${msg.sessionView.phase} does not match its conversation; treating as loading`,
    );
    view = { ...msg.sessionView, phase: "loading" };
  }
  return { ...state, chat, sessionView: view };
}

export function desktopReducer(state: DesktopState, action: DesktopAction): DesktopState {
  switch (action.type) {
    case "chat": {
      if (action.action.type === "host") {
        const msg = action.action.msg;
        if (msg.type === "init" || msg.type === "snapshot") {
          return applySessionFrame(state, msg);
        }
      }
      // Incremental messages only append to the timeline; which pane is on screen follows from
      // the frame the host last sent and is derived at render time, not tracked here.
      return { ...state, chat: chatReducer(state.chat, action.action) };
    }
    case "desktop":
      return applyDesktopEvent(state, action.event);
    case "route":
      return {
        ...state,
        route: action.route,
        settingsSection: action.route === "settings" ? (action.settingsSection ?? "model") : null,
        paletteOpen: false,
      };
    case "workspace":
      return { ...state, workspace: action.state };
    case "runs":
      return { ...state, runs: action.runs, runsError: null };
    case "runsError":
      return { ...state, runsError: action.error };
    case "settings":
      return { ...state, settings: action.settings };
    case "toggleSidebar":
      return { ...state, sidebarOpen: action.open ?? !state.sidebarOpen };
    case "togglePanel":
      return { ...state, panelOpen: action.open ?? !state.panelOpen, panelTab: action.tab ?? state.panelTab };
    case "openFile": {
      const existing = state.docs.find((d) => d.kind === "file" && d.path === action.path);
      if (existing && existing.kind === "file") {
        const revealSeq = (existing.revealSeq ?? 0) + (action.line !== undefined ? 1 : 0);
        const docs = state.docs.map((d) =>
          d.id === existing.id && d.kind === "file"
            ? { ...d, line: action.line, endLine: action.endLine, revealSeq: action.line !== undefined ? revealSeq : d.revealSeq }
            : d,
        );
        return { ...state, panelOpen: true, panelTab: "files", activeDocId: existing.id, docs };
      }
      const doc: OpenDoc = {
        id: `doc-${(docSeq += 1)}`,
        kind: "file",
        path: action.path,
        line: action.line,
        endLine: action.endLine,
        revealSeq: action.line !== undefined ? 1 : 0,
      };
      return { ...state, panelOpen: true, panelTab: "files", docs: [...state.docs, doc], activeDocId: doc.id };
    }
    case "openDiff": {
      const doc: OpenDoc = { id: `doc-${(docSeq += 1)}`, kind: "diff", title: action.title, path: action.path, original: action.original, modified: action.modified };
      return { ...state, panelOpen: true, panelTab: "files", docs: [...state.docs, doc], activeDocId: doc.id };
    }
    case "activateDoc":
      return { ...state, activeDocId: action.id, panelOpen: true, panelTab: "files" };
    case "closeDoc": {
      const idx = state.docs.findIndex((d) => d.id === action.id);
      if (idx < 0) return state;
      const docs = state.docs.filter((d) => d.id !== action.id);
      let activeDocId = state.activeDocId;
      if (activeDocId === action.id) {
        const neighbour = docs[Math.min(idx, docs.length - 1)];
        activeDocId = neighbour ? neighbour.id : null;
      }
      return { ...state, docs, activeDocId };
    }
    case "palette":
      return { ...state, paletteOpen: action.open, filePickerOpen: action.open ? false : state.filePickerOpen };
    case "filePicker":
      return { ...state, filePickerOpen: action.open };
    case "toast":
      toastSeq += 1;
      return { ...state, toast: { id: toastSeq, level: action.level, message: action.message } };
    case "dismissToast":
      return { ...state, toast: null };
    case "attachPath":
      attachSeq += 1;
      return { ...state, pendingAttach: { id: attachSeq, path: action.path } };
  }
}

function applyDesktopEvent(state: DesktopState, ev: DesktopEvent): DesktopState {
  switch (ev.type) {
    case "workspace":
      return { ...state, workspace: ev.state };
    case "settings":
      return { ...state, settings: ev.settings };
    case "openFile":
      return desktopReducer(state, { type: "openFile", path: ev.path, line: ev.line, endLine: ev.endLine });
    case "openDiff":
      return desktopReducer(state, { type: "openDiff", title: ev.title, path: ev.path, original: ev.original, modified: ev.modified });
    case "updater":
      return { ...state, updater: ev.status };
    case "systemTheme":
      return { ...state, systemDark: ev.dark };
    case "command":
      switch (ev.command) {
        case "settings":
          return { ...state, route: state.route === "settings" ? "main" : "settings" };
        case "palette":
          return { ...state, paletteOpen: !state.paletteOpen };
        case "toggleSidebar":
          return { ...state, sidebarOpen: !state.sidebarOpen };
        case "togglePanel":
          return { ...state, panelOpen: !state.panelOpen };
        case "newTask":
          return { ...state, route: "main" };
        case "usage":
          return { ...state, route: state.route === "usage" ? "main" : "usage", paletteOpen: false };
        case "mcp":
          return { ...state, route: "connectors", paletteOpen: false };
      }
      return state;
    case "terminal:data":
    case "terminal:exit":
      return state;
  }
}

export function conversationTitle(chat: ChatState): string | null {
  const first = chat.conversation.runs[0];
  return first ? first.prompt : null;
}

export function makeDraftId(): string {
  return `${SIDEBAR_DRAFT_RUN_ID_PREFIX}${Date.now()}`;
}
