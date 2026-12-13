// Host messaging injected by each shell (VS Code webview, Electron renderer).

import type { HostToWebview, WebviewToHost } from "@laji/client-core/shared/messages";

export type HostPost = (msg: WebviewToHost) => void;
export type HostMessageHandler = (msg: HostToWebview) => void;
export type HostSubscribe = (handler: HostMessageHandler) => () => void;

let postFn: HostPost | null = null;
let subscribeFn: HostSubscribe | null = null;

export function configureHostBridge(post: HostPost, onHostMessage: HostSubscribe): void {
  postFn = post;
  subscribeFn = onHostMessage;
}

export function post(msg: WebviewToHost): void {
  if (!postFn) throw new Error("agent-ui host bridge not configured");
  postFn(msg);
}

export function onHostMessage(handler: HostMessageHandler): () => void {
  if (!subscribeFn) throw new Error("agent-ui host bridge not configured");
  return subscribeFn(handler);
}
