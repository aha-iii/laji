// Desktop shell state. The chat part is the upstream webview reducer
// (`@nerve-ext/webview/state`) driven by the same host messages; the rest is
// desktop-only: route, workspace list, task list, panel, open documents.
//
// Session UI: one frame from the host — init/snapshot always bundle
// `conversation` + `sessionView`; the renderer applies both together.

import type { CrossSessionAttention, HostToWebview } from "@laji/client-core/shared/messages";
import type { AppState as ChatState, AppAction as ChatAction } from "@nerve-ext/webview/state";
import { appReducer as chatReducer, initialState as chatInitial } from "@nerve-ext/webview/state";

import type { TodoEntry } from "@laji/client-core/shared/events";
import type { PlanDecision } from "@laji/client-core/shared/model";
import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";
import { resolvePlanBuildState } from "@nerve-ext/webview/run-activity";

import type { DesktopEvent, UpdaterStatus, WorkspaceState } from "../../shared/desktop-messages";
import type { RunListEntry } from "../../shared/run-list";
import { SIDEBAR_DRAFT_RUN_ID_PREFIX } from "../../shared/run-list";
import type { DesktopSettings } from "../../shared/settings";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { normalizeSettings } from "../../shared/settings";
import {
  EMPTY_SESSION_VIEW,
  sessionViewMatchesConversation,
  type SessionView,
} from "../../shared/session-view";
import type { RunReviewFilePayload } from "../../shared/desktop-messages";
import { openDocsAfterWorkspaceSwitch } from "./workspace-switch";
import type { SettingsSection } from "../components/SettingsShell";

export type Route =
  | "main"
  | "settings"
  | "connectors"
  | "usage"
  | "skills"
  | "experts"
  | "workshop"
  | "automation";
export type PanelTab = "changes" | "files" | "terminal" | "tree" | "notifications" | "artifacts";
/** Tool windows that live in the bottom drawer (JetBrains-style "Git" window). */
export type DrawerTab = "log" | "commit" | "conflicts";

export type OpenDoc =
  | { id: string; kind: "file"; path: string; line?: number; endLine?: number; revealSeq?: number }
  | {
      id: string;
      kind: "diff";
      title: string;
      path: string | null;
      original: string;
      modified: string;
      unifiedPreview?: string;
    }
  | { id: string; kind: "runReview"; title: string; runId: string; files: RunReviewFilePayload[] }
  | {
      id: string;
      kind: "plan";
      runId: string;
      callId: string;
      virtualPath: string;
      title: string;
      markdown: string;
      draftMarkdown: string;
      decision: PlanDecision;
      editing: boolean;
      /** Approved plan with active execution (show executing badge in doc toolbar). */
      building: boolean;
      /** Live todo checklist synced from the run after Build. */
      planTodos: TodoEntry[];
    };

/** Stable tab id for a plan proposal (`runId` + `callId`). */
export function planDocId(runId: string, callId: string): string {
  return `plan:${runId}:${callId}`;
}

function derivePlanDocRuntime(
  runId: string,
  callId: string,
  runs: ReturnType<typeof normalizeConversationState>["runs"],
): { building: boolean; planTodos: TodoEntry[] } {
  const run = runs.find((r) => r.runId === runId);
  if (!run) return { building: false, planTodos: [] };
  const item = run.items.find((i) => i.kind === "plan" && i.callId === callId);
  if (!item || item.kind !== "plan") return { building: false, planTodos: [] };
  if (item.decision !== "approved" && item.decision !== "edited") {
    return { building: false, planTodos: [] };
  }
  const build = resolvePlanBuildState(run, runs);
  if (!build) return { building: false, planTodos: [] };
  return { building: !build.terminal, planTodos: build.todos };
}

/** Virtual path shown on the plan doc tab (Cursor-style `.plan.md`). */
export function planVirtualPath(title: string): string {
  const slug =
    title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "plan";
  return `.laji/plans/${slug}.plan.md`;
}

export interface Toast {
  id: number;
  level: "info" | "error";
  message: string;
}

export interface DesktopState {
  chat: ChatState;
  /** Bundled with every host init/snapshot — never updated alone. */
  sessionView: SessionView;
  /**
   * 所有保留会话的待回应卡片（审批 / 计划 / 提问 / 模式切换），主进程随帧下发。
   * 与 `chat.conversation` 里的 `pending*` 不同：那些只看当前会话。
   */
  crossAttention: CrossSessionAttention[];
  route: Route;
  workspace: WorkspaceState | null;
  runs: RunListEntry[] | null;
  runsError: string | null;
  settings: DesktopSettings;
  systemDark: boolean;
  panelOpen: boolean;
  panelTab: PanelTab;
  /** Bottom drawer (Git log / Commit) — docks below the conversation column. */
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  /** Drawer height in px; the component clamps it to the viewport. */
  drawerHeight: number;
  docs: OpenDoc[];
  activeDocId: string | null;
  paletteOpen: boolean;
  filePickerOpen: boolean;
  toast: Toast | null;
  updater: UpdaterStatus | null;
  pendingAttach: { id: number; path: string } | null;
  /** Text an external surface (desktop pet) staged into the composer; consumed once by id. */
  pendingPrompt: { id: number; text: string } | null;
  settingsSection: SettingsSection | null;
  /** Open skills/connectors hub and focus one entry (detail sheet / edit dialog). */
  hubFocus: string | null;
  /** 进入设置前所在的页面：设置页的返回按钮回到这里（在哪个页面打开就回哪个页面）。 */
  settingsReturnRoute: Route;
}

export const initialDesktopState: DesktopState = {
  chat: chatInitial,
  sessionView: { ...EMPTY_SESSION_VIEW },
  crossAttention: [],
  route: "main",
  workspace: null,
  runs: null,
  runsError: null,
  settings: DEFAULT_SETTINGS,
  systemDark: true,
  panelOpen: false,
  panelTab: "files",
  drawerOpen: false,
  drawerTab: "log",
  drawerHeight: 320,
  docs: [],
  activeDocId: null,
  paletteOpen: false,
  filePickerOpen: false,
  toast: null,
  updater: null,
  pendingAttach: null,
  pendingPrompt: null,
  settingsSection: null,
  hubFocus: null,
  settingsReturnRoute: "main",
};

export type DesktopAction =
  | { type: "chat"; action: ChatAction }
  | { type: "desktop"; event: DesktopEvent }
  | { type: "route"; route: Route; settingsSection?: SettingsSection; hubFocus?: string | null }
  | { type: "hubFocusClear" }
  | { type: "workspace"; state: WorkspaceState }
  | { type: "runs"; runs: RunListEntry[] }
  | { type: "runsError"; error: string }
  | { type: "settings"; settings: DesktopSettings }
  | { type: "toggleSidebar"; open?: boolean }
  | { type: "toggleFloatToolRail"; open?: boolean }
  | { type: "toggleTurnNav"; open?: boolean }
  | { type: "toggleActivityStrip"; open?: boolean }
  | { type: "togglePanel"; open?: boolean; tab?: PanelTab }
  | { type: "toggleDrawer"; open?: boolean; tab?: DrawerTab }
  | { type: "drawerHeight"; height: number }
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  | {
      type: "openDiff";
      title: string;
      path: string | null;
      original: string;
      modified: string;
      unifiedPreview?: string;
    }
  | { type: "openRunReview"; title: string; runId: string; files: RunReviewFilePayload[] }
  | {
      type: "openPlan";
      runId: string;
      callId: string;
      title: string;
      markdown: string;
      /** Daemon 落盘的真实路径；缺省时回退到按标题推导的虚拟路径。 */
      path?: string;
      decision: PlanDecision;
      editing?: boolean;
    }
  | { type: "updatePlanDocDraft"; id: string; draftMarkdown: string }
  | { type: "setPlanDocEditing"; id: string; editing: boolean }
  | { type: "syncPlanFromConversation"; conversation: ConversationState }
  | { type: "activateDoc"; id: string }
  | { type: "closeDoc"; id: string }
  | { type: "palette"; open: boolean }
  | { type: "filePicker"; open: boolean }
  | { type: "toast"; level: Toast["level"]; message: string }
  | { type: "dismissToast" }
  | { type: "attachPath"; path: string }
  | { type: "prefillPrompt"; text: string };

let toastSeq = 0;
let attachSeq = 0;
let promptSeq = 0;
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
  return { ...state, chat, sessionView: view, crossAttention: msg.crossAttention ?? state.crossAttention };
}

/** Open docs hold workspace-relative paths: carrying them across a workspace switch
 *  makes the panel show the previous workspace's files and then fail with ENOENT
 *  when the new root has no such path. A real switch starts from an empty tab set. */
function withWorkspaceState(state: DesktopState, next: WorkspaceState | null): DesktopState {
  const { docs, activeDocId } = openDocsAfterWorkspaceSwitch(
    state.workspace?.current?.path,
    next?.current?.path,
    state.docs,
    state.activeDocId,
  );
  return { ...state, workspace: next, docs, activeDocId };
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
      //
      // 子 reducer 返回原引用（内容未变的弹层帧、水位以下的重投帧）时，外层也必须返回原 state：
      // 这里无条件 `{ ...state }` 会造出一份新 state，React 便会重渲整棵 chat 树，连下面
      // `chatReducer` 里的引用保护也一起被抵消（子 agent 弹层每帧的渲成本与已渲染行数成正比）。
      const chat = chatReducer(state.chat, action.action);
      return chat === state.chat ? state : { ...state, chat };
    }
    case "desktop":
      return applyDesktopEvent(state, action.event);
    case "route":
      return {
        ...state,
        route: action.route,
        // 记住是从哪个页面进的设置：设置页的返回据此回退，而不是固定回 main。
        settingsReturnRoute:
          action.route === "settings" && state.route !== "settings" ? state.route : state.settingsReturnRoute,
        settingsSection: action.route === "settings" ? (action.settingsSection ?? "general") : null,
        hubFocus: action.hubFocus !== undefined ? action.hubFocus : null,
        paletteOpen: false,
      };
    case "hubFocusClear":
      return { ...state, hubFocus: null };
    case "workspace":
      return withWorkspaceState(state, action.state);
    case "runs":
      return { ...state, runs: action.runs, runsError: null };
    case "runsError":
      return { ...state, runsError: action.error };
    case "settings":
      // 兜底 normalize：旧 main / 旧持久化可能缺新字段（如 composerHidden），缺省补全防渲染崩溃。
      return { ...state, settings: normalizeSettings(action.settings) };
    case "toggleSidebar":
      return {
        ...state,
        settings: {
          ...state.settings,
          showSessionNav: action.open ?? !state.settings.showSessionNav,
        },
      };
    case "toggleFloatToolRail":
      return {
        ...state,
        settings: {
          ...state.settings,
          showFloatToolRail: action.open ?? !state.settings.showFloatToolRail,
        },
      };
    case "toggleTurnNav":
      return {
        ...state,
        settings: {
          ...state.settings,
          showTurnNav: action.open ?? !state.settings.showTurnNav,
        },
      };
    case "toggleActivityStrip":
      return {
        ...state,
        settings: {
          ...state.settings,
          showActivityStrip: action.open ?? !state.settings.showActivityStrip,
        },
      };
    case "togglePanel":
      return { ...state, panelOpen: action.open ?? !state.panelOpen, panelTab: action.tab ?? state.panelTab };
    case "toggleDrawer": {
      // Clicking the same tool-window button again collapses the drawer.
      const sameTab = action.tab === undefined || action.tab === state.drawerTab;
      const open = action.open ?? (sameTab ? !state.drawerOpen : true);
      return { ...state, drawerOpen: open, drawerTab: action.tab ?? state.drawerTab };
    }
    case "drawerHeight":
      return { ...state, drawerHeight: action.height };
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
    case "openRunReview": {
      const id = `run-review-${action.runId}`;
      const without = state.docs.filter((d) => d.id !== id);
      const doc: OpenDoc = {
        id,
        kind: "runReview",
        title: action.title,
        runId: action.runId,
        files: action.files,
      };
      return { ...state, panelOpen: true, panelTab: "changes", docs: [...without, doc], activeDocId: id };
    }
    case "openDiff": {
      const withoutPlain =
        action.path !== null ? state.docs.filter((d) => !(d.kind === "file" && d.path === action.path)) : state.docs;
      const existing = withoutPlain.find((d) => d.kind === "diff" && d.path === action.path);
      if (existing && existing.kind === "diff") {
        const docs = withoutPlain.map((d) =>
          d.id === existing.id
            ? {
                ...existing,
                title: action.title,
                original: action.original,
                modified: action.modified,
                unifiedPreview: action.unifiedPreview,
              }
            : d,
        );
        return { ...state, panelOpen: true, panelTab: "changes", activeDocId: existing.id, docs };
      }
      const doc: OpenDoc = {
        id: `doc-${(docSeq += 1)}`,
        kind: "diff",
        title: action.title,
        path: action.path,
        original: action.original,
        modified: action.modified,
        unifiedPreview: action.unifiedPreview,
      };
      return { ...state, panelOpen: true, panelTab: "changes", docs: [...withoutPlain, doc], activeDocId: doc.id };
    }
    case "openPlan": {
      const id = planDocId(action.runId, action.callId);
      const existing = state.docs.find((d) => d.id === id);
      const virtualPath =
        existing?.kind === "plan"
          ? existing.virtualPath
          : (action.path?.trim() || planVirtualPath(action.title));
      const editing = action.editing ?? (existing?.kind === "plan" ? existing.editing : false);
      const runs = normalizeConversationState(state.chat.conversation).runs;
      const runtime = derivePlanDocRuntime(action.runId, action.callId, runs);
      const doc: OpenDoc =
        existing?.kind === "plan"
          ? {
              ...existing,
              title: action.title,
              markdown: action.markdown,
              draftMarkdown: editing ? existing.draftMarkdown : action.markdown,
              decision: action.decision,
              editing,
              building: runtime.building,
              planTodos: runtime.planTodos,
            }
          : {
              id,
              kind: "plan",
              runId: action.runId,
              callId: action.callId,
              virtualPath,
              title: action.title,
              markdown: action.markdown,
              draftMarkdown: action.markdown,
              decision: action.decision,
              editing,
              building: runtime.building,
              planTodos: runtime.planTodos,
            };
      const docs = existing ? state.docs.map((d) => (d.id === id ? doc : d)) : [...state.docs, doc];
      return { ...state, panelOpen: true, panelTab: "files", docs, activeDocId: id };
    }
    case "updatePlanDocDraft": {
      const docs = state.docs.map((d) =>
        d.id === action.id && d.kind === "plan" ? { ...d, draftMarkdown: action.draftMarkdown } : d,
      );
      return { ...state, docs };
    }
    case "setPlanDocEditing": {
      const docs = state.docs.map((d) => {
        if (d.id !== action.id || d.kind !== "plan") return d;
        // 铅笔是查看/编辑切换，不是回滚：退出编辑时保留草稿，Build 再决定是否提交。
        return {
          ...d,
          editing: action.editing,
          draftMarkdown: action.editing && !d.draftMarkdown ? d.markdown : d.draftMarkdown,
        };
      });
      return { ...state, docs };
    }
    case "syncPlanFromConversation": {
      const runs = normalizeConversationState(action.conversation).runs;
      let changed = false;
      const docs = state.docs.map((d) => {
        if (d.kind !== "plan") return d;
        const run = runs.find((r) => r.runId === d.runId);
        const item = run?.items.find((i) => i.kind === "plan" && i.callId === d.callId);
        if (!item || item.kind !== "plan") return d;
        const runtime = derivePlanDocRuntime(d.runId, d.callId, runs);
        const next = {
          ...d,
          markdown: item.planMarkdown,
          // 归档路径以最新事件为准（首次 auto-open 可能早于落盘）。
          virtualPath: item.planPath?.trim() || d.virtualPath,
          decision: item.decision,
          draftMarkdown: d.editing ? d.draftMarkdown : item.planMarkdown,
          building: runtime.building,
          planTodos: runtime.planTodos,
        };
        const todosChanged =
          next.planTodos.length !== d.planTodos.length ||
          next.planTodos.some((todo, i) => {
            const prev = d.planTodos[i];
            return !prev || prev.id !== todo.id || prev.status !== todo.status;
          });
        if (
          next.markdown !== d.markdown ||
          next.decision !== d.decision ||
          next.draftMarkdown !== d.draftMarkdown ||
          next.building !== d.building ||
          todosChanged
        ) {
          changed = true;
        }
        return next;
      });
      return changed ? { ...state, docs } : state;
    }
    case "activateDoc": {
      const doc = state.docs.find((d) => d.id === action.id);
      const panelTab = doc?.kind === "runReview" || doc?.kind === "diff" ? "changes" : "files";
      return { ...state, activeDocId: action.id, panelOpen: true, panelTab };
    }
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
    case "prefillPrompt":
      promptSeq += 1;
      return { ...state, pendingPrompt: { id: promptSeq, text: action.text } };
  }
}

function applyDesktopEvent(state: DesktopState, ev: DesktopEvent): DesktopState {
  switch (ev.type) {
    case "workspace":
      return withWorkspaceState(state, ev.state);
    case "settings":
      return { ...state, settings: ev.settings };
    case "openFile":
      return desktopReducer(state, { type: "openFile", path: ev.path, line: ev.line, endLine: ev.endLine });
    case "openDiff":
      return desktopReducer(state, {
        type: "openDiff",
        title: ev.title,
        path: ev.path,
        original: ev.original,
        modified: ev.modified,
        unifiedPreview: ev.unifiedPreview,
      });
    case "openRunReview":
      return desktopReducer(state, {
        type: "openRunReview",
        title: ev.title,
        runId: ev.runId,
        files: ev.files,
      });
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
          return desktopReducer(state, { type: "toggleSidebar" });
        case "toggleFloatToolRail":
          return desktopReducer(state, { type: "toggleFloatToolRail" });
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
    case "editor:windows":
      // Open-editor tracking lives in `useEditorWindows`; ignore here so state is not wiped.
      return state;
    case "snipAttach":
      return desktopReducer({ ...state, route: "main" }, { type: "attachPath", path: ev.path });
    case "composerPrefill":
      return desktopReducer({ ...state, route: "main" }, { type: "prefillPrompt", text: ev.text });
    case "notice":
      return desktopReducer(state, { type: "toast", level: ev.level, message: ev.message });
    case "terminal:data":
    case "terminal:exit":
      return state;
    default:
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
