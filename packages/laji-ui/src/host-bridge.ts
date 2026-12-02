// Host messaging injected by each shell (VS Code webview, Electron renderer).

export type HostPost = (msg: unknown) => void;
export type HostMessageHandler = (msg: unknown) => void;
export type HostSubscribe = (handler: HostMessageHandler) => () => void;

let postFn: HostPost | null = null;
let subscribeFn: HostSubscribe | null = null;

export function configureHostBridge(post: HostPost, onHostMessage: HostSubscribe): void {
  postFn = post;
  subscribeFn = onHostMessage;
}

export function post(msg: unknown): void {
  if (!postFn) throw new Error("agent-ui host bridge not configured");
  postFn(msg);
}

export function onHostMessage(handler: HostMessageHandler): () => void {
  if (!subscribeFn) throw new Error("agent-ui host bridge not configured");
  return subscribeFn(handler);
}
