// Renderer access to the preload bridge. `post` / `onHostMessage` have the same
// shape as the extension webview's `vscode.ts`, so the shared components' callers
// look identical; `invoke` covers desktop-only requests.

import type { HostToWebview, WebviewToHost } from "@laji/client-core/shared/messages";

import type { DesktopEvent, InvokeMethod, InvokeParams, InvokeResult } from "../shared/desktop-messages";
import type { NerveBridge } from "../preload/api";

function bridge(): NerveBridge {
  const b = window.nerve;
  if (!b) {
    throw new Error("preload bridge missing: the renderer must run inside the Laji desktop window");
  }
  return b;
}

function bridgeOptional(): NerveBridge | null {
  return window.nerve ?? null;
}

/** Resolve once `window.nerve` is injected by preload (avoids mount-time race in dev). */
export function whenBridgeReady(timeoutMs = 10_000): Promise<NerveBridge> {
  const existing = bridgeOptional();
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const b = bridgeOptional();
      if (b) {
        resolve(b);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error("preload bridge missing: the renderer must run inside the Laji desktop window"));
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
}

export function post(msg: WebviewToHost): void {
  void whenBridgeReady().then((b) => b.postSession(msg));
}

export function onHostMessage(handler: (msg: HostToWebview) => void): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void whenBridgeReady().then((b) => {
    if (cancelled) return;
    off = b.onSessionEvent(handler);
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

export function onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void whenBridgeReady().then((b) => {
    if (cancelled) return;
    off = b.onDesktopEvent(handler);
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

export function invoke<M extends InvokeMethod>(method: M, params: InvokeParams<M>): Promise<InvokeResult<M>> {
  return whenBridgeReady().then((b) => b.invoke(method, params));
}

export const isMac = (): boolean => {
  const p = bridgeOptional()?.platform;
  return p === "darwin" || (p === undefined && /Mac/i.test(navigator.platform));
};

/** Modifier label for shortcut hints. */
export function modKey(): string {
  return isMac() ? "⌘" : "Ctrl";
}

export { getLocale } from "./i18n";
