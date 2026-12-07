// Renderer access to the preload bridge. Thin typed wrapper over `window.nerve`.

import type {
  DesktopEvent,
  InvokeMethod,
  InvokeParams,
  InvokeResult,
} from "../shared/desktop-messages";

export function invoke<M extends InvokeMethod>(
  method: M,
  params: InvokeParams<M>,
): Promise<InvokeResult<M>> {
  return window.nerve.invoke(method, params);
}

export function onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void {
  return window.nerve.onDesktopEvent(handler);
}

export function platform(): string {
  return window.nerve.platform;
}
