// Shape of `window.nerve` exposed by the preload script. Declared separately so
// the renderer's TypeScript project can import the type without pulling in the
// `electron` module.

import type { HostToWebview, WebviewToHost } from "@laji/client-core/shared/messages";

import type { DesktopEvent, InvokeMethod, InvokeParams, InvokeResult, PlatformName } from "../shared/desktop-messages";

export interface NerveBridge {
  /** Desktop request / response; rejects with the main-process error message. */
  invoke<M extends InvokeMethod>(method: M, params: InvokeParams<M>): Promise<InvokeResult<M>>;
  /** Push events from the main process; returns the unsubscribe function. */
  onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void;
  /** Chat session protocol (upstream `WebviewToHost` / `HostToWebview`). */
  postSession(msg: WebviewToHost): void;
  onSessionEvent(handler: (msg: HostToWebview) => void): () => void;
  platform: PlatformName;
  /** Absolute path of a file dropped from the OS; Electron 32+ removed `File.path`. */
  getPathForFile(file: File): string;
}

declare global {
  interface Window {
    nerve: NerveBridge;
  }
}
