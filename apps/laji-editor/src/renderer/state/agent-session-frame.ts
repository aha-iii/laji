// Shared session frame reducer slice — same rules as `desktopReducer` chat + sessionView.

import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { AppState as ChatState, AppAction as ChatAction } from "@nerve-ext/webview/state";
import { appReducer as chatReducer, initialState as chatInitial } from "@nerve-ext/webview/state";

import {
  EMPTY_SESSION_VIEW,
  sessionViewMatchesConversation,
  type SessionView,
} from "../../shared/session-view";

export interface AgentSessionState {
  chat: ChatState;
  sessionView: SessionView;
}

export const initialAgentSessionState: AgentSessionState = {
  chat: chatInitial,
  sessionView: { ...EMPTY_SESSION_VIEW },
};

export type AgentSessionAction =
  | { type: "host"; msg: HostToWebview }
  | { type: "chat"; action: ChatAction };

export function agentSessionReducer(state: AgentSessionState, action: AgentSessionAction): AgentSessionState {
  if (action.type === "chat") {
    if (action.action.type === "host") {
      const msg = action.action.msg;
      if (msg.type === "init" || msg.type === "snapshot") {
        return applySessionFrame(state, msg);
      }
    }
    return { ...state, chat: chatReducer(state.chat, action.action) };
  }

  const msg = action.msg;
  if (msg.type === "init" || msg.type === "snapshot") {
    return applySessionFrame(state, msg);
  }
  return { ...state, chat: chatReducer(state.chat, { type: "host", msg }) };
}

function applySessionFrame(
  state: AgentSessionState,
  msg: Extract<HostToWebview, { type: "init" | "snapshot" }>,
): AgentSessionState {
  const chat = chatReducer(state.chat, { type: "host", msg });
  let view = msg.sessionView ?? state.sessionView;
  if (msg.sessionView && !sessionViewMatchesConversation(msg.sessionView, chat.conversation)) {
    console.warn(
      `[nerve:agent-session] ${msg.type} sessionView phase=${msg.sessionView.phase} does not match its conversation; treating as loading`,
    );
    view = { ...msg.sessionView, phase: "loading" };
  }
  return { ...state, chat, sessionView: view };
}
